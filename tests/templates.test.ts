// Templates (templates/README.md, src/templates/assemble.ts): every catalog entry assembles to a bot that passes
// camel-builder's check with no problem and no warning, within the typecheck's limits; and lib/core and leveling do what
// they say, run through the real runtime as a preview runs a bot (tests/template-harness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { addModules, assembleTemplate, botTs, readCatalog, resolveModules, type CatalogEntry } from "../src/templates/assemble.ts";
import { ALL_IN_ONE, BUNDLE_BUDGET, bundleSize, checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

/** A typecheck's wall time in a warm worker, at most: the real check stops at 15 s, on 2 workers a node shares. */
const TYPECHECK_WARM_MS = 4_000;
const TYPECHECK_COLD_MS = 8_000;

test("every catalog entry, and core alone, assembles to a bot that checks clean: no problems, no warnings, within limits", { skip, timeout: 120_000 }, async () => {
  const entries: Array<[string, string[]]> = [["core alone", []], ...readCatalog().map((entry): [string, string[]] => [entry.id, [entry.id]])];
  const sizes = new Map<string, number>();
  for (const [name, ids] of entries) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, [], name);
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${name}: problems`);
    assert.deepEqual(checked.warnings, [], `${name}: warnings`);
    const budget = checked.commands!;
    assert.ok(budget.total <= budget.limits.total && budget.top <= budget.limits.top && budget.characters <= budget.limits.characters, `${name}: ${JSON.stringify(budget)}`);
    for (const [group, count] of Object.entries(budget.groups)) assert.ok(count <= budget.limits.perGroup, `${name}: group ${group}`);
    assert.ok(checked.typecheckMs.warm <= TYPECHECK_WARM_MS && checked.typecheckMs.cold <= TYPECHECK_COLD_MS, `${name}: typecheck ${JSON.stringify(checked.typecheckMs)}`);
    console.log(JSON.stringify({ template: name, files: Object.keys(files).length, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters }, handlers: checked.handlers }));
    sizes.set(name, checked.bundleBytes);
  }
  // The bundle budget (template-harness.ts): core whole, each module's own code (with every core helper kept on both
  // sides, so a helper a module happens to use counts as core's), and the commonest all-in-one and every combo under
  // the limit with room for the bot's own code.
  const core = await withAllOfCore([]);
  assert.ok(core <= BUNDLE_BUDGET.core, `core with every helper bundles to ${core} bytes: its budget is ${BUNDLE_BUDGET.core}`);
  const catalog = readCatalog();
  for (const entry of catalog.filter(found => found.kind === "module")) {
    const own = (await withAllOfCore([entry.id])) - core;
    console.log(JSON.stringify({ module: entry.id, ownBytes: own, target: BUNDLE_BUDGET.target(entry.id), ceiling: BUNDLE_BUDGET.module(entry.id) }));
    assert.ok(own <= BUNDLE_BUDGET.module(entry.id), `${entry.id}'s own code bundles to ${own} bytes: its ceiling is ${BUNDLE_BUDGET.module(entry.id)} (target ${BUNDLE_BUDGET.target(entry.id)})`);
  }
  const built = new Set(catalog.map(entry => entry.id));
  const sets: Array<[string, string[]]> = [
    ["the commonest all-in-one", ALL_IN_ONE.filter(id => built.has(id))],
    ...catalog.filter(entry => entry.kind === "combo").map((entry): [string, string[]] => [entry.id, entry.modules ?? []]),
  ];
  for (const [name, ids] of sets) {
    const together = await bundleSize(ids, pool);
    assert.ok(together.bytes <= BUNDLE_BUDGET.limit - BUNDLE_BUDGET.ownCode, `${name} (${ids.join(", ")}): ${JSON.stringify(together)}, leaving under ${BUNDLE_BUDGET.ownCode} bytes for the bot's own code`);
    console.log(JSON.stringify({ template: name, modules: ids, bundleBytes: together.bytes, ofLimit: together.share }));
  }
});

/** A bot of these modules with every export of lib/core kept, bundled: its bytes. */
async function withAllOfCore(ids: string[]): Promise<number> {
  const { files } = await assembleTemplate(ids);
  const bot = `${files["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n`;
  return (await bundleSize({ ...files, "bot.ts": bot }, pool)).bytes;
}

/** A bot of catalog modules and a test module of its own (lib/probe/index.ts), composed last. */
async function withProbe(ids: string[], probe: string): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  return { ...files, "lib/probe/index.ts": probe, "bot.ts": botTs([...modules, "probe"]) };
}

const sent = (run: Run) => run.calls.filter(call => call.method === "send");
const logged = (run: Run, pattern: RegExp) => run.logs.filter(line => pattern.test(line));
const memberXp = (rig: TemplateRig, guild: string, user: string) => rig.query<{ xp: number; level: number }>("select xp, level from leveling_members where guild_id = ? and user_id = ?", guild, user)[0];
/** Leveling's settings in a server, stored as /settings stores them. */
const setLeveling = (rig: TemplateRig, guild: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));

test("a message earns XP once per cooldown in three queries; bots earn none; a message for another camel bot still counts", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    const first = await rig.message("hello there");
    assert.equal(first.outcome.ok, true, first.outcome.error);
    assert.ok(first.sql.some(sql => /create table if not exists core_settings/.test(sql)), "the first event makes core's tables");
    const xp = memberXp(rig, IDS.guildA, IDS.ada)!.xp;
    assert.ok(xp >= 15 && xp <= 25, String(xp));
    const second = await rig.message("and again");
    assert.equal(memberXp(rig, IDS.guildA, IDS.ada)!.xp, xp, "on cooldown");
    // The migrations' check, the server's settings, the XP upsert: nothing else on a message's way through.
    assert.deepEqual(second.sql.map(sql => sql.split(/\s+/).slice(0, 2).join(" ")), ["select module,", "select module,", "insert into"]);
    assert.deepEqual(second.calls, []);
    const bot = await rig.message("beep", { user: { id: IDS.bo, name: "Bo" }, fromBot: true });
    assert.equal(bot.sql.length, 1);
    assert.equal(memberXp(rig, IDS.guildA, IDS.bo), undefined);
    await rig.message("mochi, roll", { user: { id: IDS.bo, name: "Bo" }, forOtherBot: true });
    assert.ok(memberXp(rig, IDS.guildA, IDS.bo)!.xp >= 15);
    // With no-XP or bonus roles set, a message on cooldown still costs one query more and no Discord call.
    setLeveling(rig, IDS.guildA, { bonusRoles: [IDS.roleA] });
    const cooling = await rig.message("more", { user: { id: IDS.bo, name: "Bo" } });
    assert.equal(cooling.sql.length, 3);
    assert.deepEqual(cooling.calls, []);
  } finally { rig.close(); }
});

test("migrations run once each; a new one runs once on the next event; one that fails turns its module off, not the bot", { skip, timeout: 60_000 }, async () => {
  const probe = (migrations: string[]) => `import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", migrations: ${JSON.stringify(migrations)},
      async message(event, ctx, core) { if (event.message.forOtherBot) return; core.log("probe heard", event.message.content); } });`;
  const v1 = ["create table if not exists probe_items (guild_id text not null, name text not null, primary key (guild_id, name))"];
  const rig = await TemplateRig.start(await withProbe(["leveling"], probe(v1)), pool);
  try {
    await rig.message("one");
    assert.deepEqual(rig.query("select module, count from core_migrations order by module"), [{ module: "core", count: 11 }, { module: "leveling", count: 3 }, { module: "probe", count: 1 }]);
    const again = await rig.message("two");
    assert.ok(!again.sql.some(sql => /^\s*(create|alter)/i.test(sql)), "nothing made twice");
    // Released with a migration added: it runs on the next event, once.
    await rig.update(await withProbe(["leveling"], probe([...v1, "alter table probe_items add column note text not null default ''"])));
    const added = await rig.message("three");
    assert.equal(added.sql.filter(sql => /^alter table probe_items/.test(sql)).length, 1);
    assert.deepEqual(rig.query("select name from pragma_table_info('probe_items') order by cid").map(row => row.name), ["guild_id", "name", "note"]);
    assert.ok(!(await rig.message("four")).sql.some(sql => /^alter/.test(sql)));
    // A migration that fails: the probe is off (its handler doesn't run), leveling keeps going.
    await rig.update(await withProbe(["leveling"], probe([...v1, "alter table probe_items add column note text not null default ''", "alter table no_such_table add column x text"])));
    const broken = await rig.message("five", { user: { id: IDS.cy, name: "Cy" } });
    assert.equal(broken.outcome.ok, true, broken.outcome.error);
    assert.equal(logged(broken, /migration 3 failed, so its handlers are off/).length, 1);
    assert.equal(logged(broken, /probe heard/).length, 0);
    assert.ok(memberXp(rig, IDS.guildA, IDS.cy)!.xp > 0);
  } finally { rig.close(); }
});

test("/settings: a private panel per module; pickers start on their values; a toggle, a typed time and a bad one; servers apart", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    const opened = await rig.command("settings");
    assert.equal(opened.outcome.ok, true, opened.outcome.error);
    const reply = opened.actions[0]!;
    assert.ok(reply.type === "reply" && reply.message.ephemeral && reply.message.layout);
    const panel = lastMessage(opened);
    assert.match(textOf(panel), /⚙️ Leveling/);
    assert.match(textOf(panel), /Level-up channel\*\*: Where they leveled up/);
    const id = rig.lastMessageId(opened);
    const picked = await rig.click("core:s:set:leveling:channel", { messageId: id, values: [IDS.levels] });
    assert.equal(picked.outcome.ok, true, picked.outcome.error);
    assert.equal(picked.actions[0]!.type, "edit");
    assert.match(textOf(lastMessage(picked)), new RegExp(`Saved: Level-up channel[\\s\\S]*Level-up channel\\*\\*: <#${IDS.levels}>`));
    const picker = components(lastMessage(picked)).find(component => component.customId === "core:s:set:leveling:channel")!;
    assert.deepEqual(picker.defaults, [IDS.levels]);
    const flipped = await rig.click("core:s:flip:leveling:announce", { messageId: id });
    assert.match(textOf(lastMessage(flipped)), /Level-up messages: Off/);
    const typed = await rig.click("core:s:ask:leveling:cooldown", { messageId: id, modal: "core-value", fields: { value: "2m 30s" } });
    assert.match(textOf(lastMessage(typed)), /XP cooldown\*\*: 2m 30s/);
    const bad = await rig.click("core:s:ask:leveling:xpMax", { messageId: id, modal: "core-value", fields: { value: "lots" } });
    assert.match(textOf(lastMessage(bad)), /Most XP a message: type a whole number from 1 to 1,000/);
    const chosen = await rig.click("core:s:set:leveling:rewardMode", { messageId: id, values: ["replace"] });
    assert.match(textOf(lastMessage(chosen)), /Reward roles kept\*\*: Only the highest reward role/);
    assert.deepEqual(JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'leveling'", IDS.guildA)[0]!.value),
      { channel: IDS.levels, announce: false, cooldown: 150_000, rewardMode: "replace" });
    // Another server has its own.
    const other = await rig.command("settings", {}, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(textOf(lastMessage(other)), /Level-up messages: On/);
  } finally { rig.close(); }
});

const NOT_ADDED = `this bot isn't added to channel ${IDS.levels} (#levels): it can only use the channels it is added to (and the ones it made, and the event's own). Add it to that channel, or post in one of its own`;

test("post(): Discord's refusals are counted per server and purpose, it stops after 3 in a row, /settings shows it, Recheck clears it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    // Every message a level-up (1,000 XP each, no cooldown), announced in #levels, where the bot isn't added.
    setLeveling(rig, IDS.guildA, { xpMin: 1000, xpMax: 1000, cooldown: 0, channel: IDS.levels });
    rig.refuse.set(IDS.levels, NOT_ADDED);
    const runs: Run[] = [];
    for (const text of ["a", "b", "c", "d", "e"]) runs.push(await rig.message(text));
    for (const run of runs) assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(runs.map(run => sent(run).length), [1, 1, 1, 0, 0], "three tries, then none");
    assert.equal(memberXp(rig, IDS.guildA, IDS.ada)!.xp, 5000, "XP goes on");
    assert.equal(logged(runs[2]!, /stopped posting in 200000000000000002 after 3 refusals/).length, 1);
    const [problem] = rig.query<{ failures: number; kind: string }>("select failures, kind from core_problems where guild = ? and module = 'leveling' and purpose = 'level-up'", IDS.guildA);
    assert.deepEqual(problem, { failures: 3, kind: "not_added" });
    // Another server is untouched.
    setLeveling(rig, IDS.guildB, { xpMin: 1000, xpMax: 1000, cooldown: 0 });
    assert.equal(sent(await rig.message("hi", { guild: IDS.guildB, channel: IDS.otherGeneral })).length, 1);
    const panel = await rig.command("settings");
    assert.match(textOf(lastMessage(panel)), new RegExp(`⚠️ \\*\\*level-up\\*\\* \\(stopped after 3 tries\\): The bot isn't added to <#${IDS.levels}>`));
    assert.ok(components(lastMessage(panel)).some(component => component.customId === "core:s:recheck:leveling:level-up"));
    rig.refuse.delete(IDS.levels);
    const rechecked = await rig.click("core:s:recheck:leveling:level-up", { messageId: rig.lastMessageId(panel) });
    assert.match(textOf(lastMessage(rechecked)), /Cleared: the bot tries again next time/);
    assert.doesNotMatch(textOf(lastMessage(rechecked)), /⚠️/);
    const posted = await rig.message("f");
    assert.equal(sent(posted).length, 1);
    assert.equal(sent(posted)[0]!.args[0], IDS.levels);
    // A different channel is tried at once, and a success clears a problem.
    rig.refuse.set(IDS.levels, NOT_ADDED);
    await rig.message("g");
    setLeveling(rig, IDS.guildA, { xpMin: 1000, xpMax: 1000, cooldown: 0, channel: IDS.general });
    assert.equal(sent(await rig.message("h"))[0]!.args[0], IDS.general);
    assert.deepEqual(rig.query("select purpose from core_problems where guild = ?", IDS.guildA), []);
  } finally { rig.close(); }
});

const TIMER_PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [
    { name: "later", group: "probe", description: "Set a timer", options: [{ name: "key", description: "Key", type: "string", required: true }, { name: "at", description: "When (ms)", type: "number", required: true }] },
    { name: "bulk", group: "probe", description: "Queue jobs", options: [{ name: "count", description: "How many", type: "integer", required: true }, { name: "fail", description: "Fail every one", type: "boolean" }] },
    { name: "boom", group: "probe", description: "Throw" },
  ] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "";
    if (event.name === "later") await core.timers.set({ guild, kind: "ping", key: String(event.options.key), when: new Date(Number(event.options.at)), data: { key: String(event.options.key) } });
    if (event.name === "bulk") {
      const items = Array.from({ length: Number(event.options.count) }, (_, n) => ({ n, fail: event.options.fail === true }));
      await core.queue.add(guild, "work", items, "moderation");
    }
    if (event.name === "boom") throw new Error("kaboom");
    await ctx.reply({ content: "ok", ephemeral: true });
  },
  async timer(timer, ctx, core) { core.log("fired", timer.guild, timer.key); },
  async job(job, ctx, core) {
    const data = job.data as { n: number; fail: boolean };
    if (data.fail) throw new Error("job failed on purpose");
    core.log("job", data.n);
  },
  async message(event, ctx, core) { if (event.message.forOtherBot) return; if (event.message.content === "throw") throw new Error("probe broke"); },
});`;

test("timers: unlimited across servers on one alarm, oldest first, the alarm set again for the next; setting one again moves it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], TIMER_PROBE), pool);
  try {
    const now = Date.now();
    const later = now + 3_600_000;
    await rig.command("later", { key: "c", at: now - 1_000 });
    await rig.command("later", { key: "a", at: now - 3_000 }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    await rig.command("later", { key: "b", at: now - 2_000 });
    await rig.command("later", { key: "d", at: later }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    await rig.command("later", { key: "e", at: later + 5_000 });
    await rig.command("later", { key: "e", at: later + 10_000 });
    assert.equal(rig.query("select count(*) as n from core_timers where module = 'probe'")[0]!.n, 5);
    assert.ok(rig.alarms.get("core:timer")! <= now + 2_000, "set for the soonest");
    const first = (await rig.alarm())!;
    assert.equal(first.outcome.ok, true, first.outcome.error);
    assert.deepEqual(logged(first, /fired/), [`info: [probe] fired ${IDS.guildB} a`, `info: [probe] fired ${IDS.guildA} b`, `info: [probe] fired ${IDS.guildA} c`]);
    assert.equal(rig.alarms.get("core:timer"), later, "set again for the next");
    const second = (await rig.alarm())!;
    assert.deepEqual(logged(second, /fired/), [`info: [probe] fired ${IDS.guildB} d`]);
    assert.equal(rig.alarms.get("core:timer"), later + 10_000, "the moved one");
    const third = (await rig.alarm())!;
    assert.deepEqual(logged(third, /fired/), [`info: [probe] fired ${IDS.guildA} e`]);
    assert.equal(rig.alarms.has("core:timer"), false, "nothing left: no alarm");
  } finally { rig.close(); }
});

test("the queue does a lane's cap a minute, waits for room, retries a failing job and drops it after 3 tries", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], TIMER_PROBE), pool);
  try {
    await rig.command("bulk", { count: 60 });
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 60);
    const first = (await rig.alarm())!;
    assert.equal(logged(first, /\[probe\] job/).length, 25, "the moderation lane's 25 a minute");
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 35);
    const waitUntil = rig.alarms.get("core:timer")!;
    assert.ok(waitUntil > Date.now() + 55_000, "waits for room");
    // Fired early (a preview's button), it does nothing: the lane is full.
    assert.equal(logged((await rig.alarm())!, /\[probe\] job/).length, 0);
    // A minute on: room again.
    rig.exec("update core_lanes set recent = '[]'");
    assert.equal(logged((await rig.alarm())!, /\[probe\] job/).length, 25);
    rig.exec("update core_lanes set recent = '[]'");
    const last = (await rig.alarm())!;
    assert.equal(logged(last, /\[probe\] job/).length, 10);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    assert.equal(rig.alarms.has("core:timer"), false);
    // Jobs that fail: tried again later, dropped after their third try.
    await rig.command("bulk", { count: 2, fail: true });
    for (let attempt = 1; attempt <= 3; attempt++) {
      rig.exec("update core_queue set not_before = 0");
      rig.exec("update core_lanes set recent = '[]'");
      const run = (await rig.alarm())!;
      assert.equal(logged(run, new RegExp(`job work failed \\(try ${attempt}\\): job failed on purpose`)).length, 2, `try ${attempt}`);
      if (attempt === 3) assert.equal(logged(run, /failed 3 times, dropped/).length, 2);
    }
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    // Many at once: added in a few statements, each under a ctx call's 128 KB.
    const many = await rig.command("bulk", { count: 4000 });
    assert.equal(many.outcome.ok, true, many.outcome.error);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 4000);
    assert.ok(many.sql.filter(sql => /^insert into core_queue/.test(sql)).length <= 3);
  } finally { rig.close(); }
});

test("the queue's drain only moves earlier: adds one after another (a join raid) never push it back", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], TIMER_PROBE), pool);
  try {
    const drainDue = () => rig.query<{ due: number }>("select due from core_timers where module = 'core' and kind = 'queue' and key = 'drain'")[0]?.due;
    const added = Date.now();
    await rig.command("bulk", { count: 1 });
    const first = drainDue()!;
    assert.ok(first >= added + 1_000 && first <= Date.now() + 1_000, "a second after the first add");
    for (let n = 0; n < 3; n++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      await rig.command("bulk", { count: 1 });
    }
    assert.equal(drainDue(), first, "the later adds leave it");
    assert.ok(rig.alarms.get("core:timer")! <= first + 100, "and the alarm for it");
    // Set for later (a full lane waits for room): an add brings it back to a second from now.
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now() + 50_000);
    await rig.command("bulk", { count: 1 });
    assert.ok(drainDue()! <= Date.now() + 1_000, "earlier");
  } finally { rig.close(); }
});

test("a module that throws: a command answers privately and fails the event; a message still reaches the other modules", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe(["leveling"], TIMER_PROBE), pool);
  try {
    const boom = await rig.command("boom");
    assert.equal(boom.outcome.ok, false);
    assert.match(boom.outcome.error ?? "", /\[probe\] \/probe boom: kaboom/);
    assert.match(textOf(lastMessage(boom)), /Something went wrong with that/);
    const thrown = await rig.message("throw");
    assert.equal(thrown.outcome.ok, true, thrown.outcome.error);
    assert.equal(logged(thrown, /\[probe\] message failed: Error: probe broke/).length, 1);
    assert.ok(memberXp(rig, IDS.guildA, IDS.ada)!.xp > 0, "leveling ran before it");
    const gone = await rig.click("nothing:here", {});
    assert.match(textOf(lastMessage(gone)), /isn't used any more/);
  } finally { rig.close(); }
});

const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole").map(call => `${call.method} ${call.args[1]} ${call.args[2]}`);

test("leveling: a level-up gives its reward roles (stack or replace) and says so; staff XP changes sync roles; a new reward reaches members past it", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    assert.match((await rig.command("level-reward", { level: 1, role: IDS.roleA })).logs.join("\n") + textOf(lastMessage(rig.runs.at(-1)!)), /level 1 get <@&400000000000000001>/);
    await rig.command("level-reward", { level: 3, role: IDS.roleB });
    setLeveling(rig, IDS.guildA, { xpMin: 1000, xpMax: 1000, cooldown: 0 });
    const up = await rig.message("hello");
    assert.equal(memberXp(rig, IDS.guildA, IDS.ada)!.level, 4);
    assert.deepEqual(roleCalls(up), [`addRole ${IDS.ada} ${IDS.roleA}`, `addRole ${IDS.ada} ${IDS.roleB}`]);
    assert.deepEqual(sent(up).map(call => [call.args[0], call.args[1]]), [[IDS.general, `🎉 <@${IDS.ada}> reached **level 4**!`]]);
    // Replace mode: only the highest, the lower taken back.
    setLeveling(rig, IDS.guildA, { xpMin: 1000, xpMax: 1000, cooldown: 0, rewardMode: "replace", announce: false });
    const bo = { id: IDS.bo, name: "Bo" };
    await rig.command("xp", { action: "set", member: IDS.bo, amount: 150 });
    assert.deepEqual(roleCalls(rig.runs.at(-1)!), [`addRole ${IDS.bo} ${IDS.roleA}`]);
    const boUp = await rig.message("hi", { user: bo });
    assert.deepEqual(roleCalls(boUp), [`addRole ${IDS.bo} ${IDS.roleB}`, `removeRole ${IDS.bo} ${IDS.roleA}`]);
    assert.deepEqual(sent(boUp), [], "announce off");
    // Staff take XP away: the roles follow the level down.
    const taken = await rig.command("xp", { action: "take", member: IDS.bo, amount: 1100 });
    assert.match(textOf(lastMessage(taken)), new RegExp(`<@${IDS.bo}> now has 50 XP: level 0`));
    assert.deepEqual(roleCalls(taken), [`removeRole ${IDS.bo} ${IDS.roleB}`]);
    // A new reward at level 2 reaches Ada (level 4, stack would give it; replace keeps roleB, her highest) through the queue.
    setLeveling(rig, IDS.guildA, { rewardMode: "stack" });
    const reward = await rig.command("level-reward", { level: 2, role: IDS.roleC });
    assert.match(textOf(lastMessage(reward)), /Updating 1 role for members already past it/);
    const drained = (await rig.alarm())!;
    assert.deepEqual(roleCalls(drained), [`addRole ${IDS.ada} ${IDS.roleC}`]);
    // The bot's role below a reward: shown in /settings, not retried; a cap reached: queued for later.
    rig.refuseRoles.set(IDS.roleA, "Discord won't let the bot give a role: its app needs the Manage Roles permission in this server, and its app's highest role must be above the member's");
    const refused = await rig.command("xp", { action: "give", member: IDS.cy, amount: 100 });
    assert.equal(refused.outcome.ok, true, refused.outcome.error);
    const panel = await rig.command("settings");
    assert.match(textOf(lastMessage(panel)), /⚠️ \*\*level-roles\*\*[^\n]*Couldn't give <@&400000000000000001>: the bot's role must be above it/);
    rig.refuseRoles.set(IDS.roleA, "slow down: a bot can make 30 moderation actions per 60 s");
    await rig.command("xp", { action: "give", member: IDS.bo, amount: 100 });
    assert.equal(rig.query<{ n: number }>("select count(*) as n from core_queue where kind = 'role'")[0]!.n, 1, "queued for when there is room");
  } finally { rig.close(); }
});

test("leveling: resetting everyone asks first, then takes reward roles back through the queue", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("level-reward", { level: 1, role: IDS.roleA });
    for (const id of [IDS.ada, IDS.bo, IDS.cy]) await rig.command("xp", { action: "set", member: id, amount: 500 });
    const asked = await rig.command("xp", { action: "reset" });
    assert.match(textOf(lastMessage(asked)), /Reset everyone's XP\?/);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from leveling_members")[0]!.n, 3, "nothing yet");
    const done = await rig.click("leveling:reset-all", { messageId: rig.lastMessageId(asked) });
    assert.match(textOf(lastMessage(done)), /3 members back to level 0\. Taking back 3 reward roles/);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from leveling_members")[0]!.n, 0);
    const drained = (await rig.alarm())!;
    assert.deepEqual(roleCalls(drained).sort(), [IDS.ada, IDS.bo, IDS.cy].map(id => `removeRole ${id} ${IDS.roleA}`).sort());
  } finally { rig.close(); }
});

test("leveling: /rank, and the leaderboard in pages of 10 with buttons; each server's own", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["leveling"], pool);
  try {
    await rig.command("help");
    for (let n = 1; n <= 23; n++) {
      rig.exec("insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, ?, ?, 0)", IDS.guildA, String(500000000000000000n + BigInt(n)), `Member ${n}`, 10_000 - n * 100);
    }
    rig.exec("insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, 'Elsewhere', 99999, 0)", IDS.guildB, IDS.ada);
    const board = await rig.command("leaderboard");
    const first = textOf(lastMessage(board));
    assert.match(first, /\*\*1\.\*\* Member 1 · Level 0 · 9,900 XP/);
    assert.match(first, /\*\*10\.\*\* Member 10/);
    assert.doesNotMatch(first, /Member 11|Elsewhere|<@/);
    assert.match(first, /23 members with XP/);
    const buttons = components(lastMessage(board)).map(component => [component.customId, component.disabled ?? false]);
    assert.deepEqual(buttons, [["leveling:top:0", true], ["leveling:top:at", true], ["leveling:top:1:next", false]]);
    const id = rig.lastMessageId(board);
    const second = await rig.click("leveling:top:1:next", { messageId: id });
    assert.equal(second.actions[0]!.type, "edit");
    assert.match(textOf(lastMessage(second)), /\*\*11\.\*\* Member 11[\s\S]*\*\*20\.\*\* Member 20/);
    const third = await rig.click("leveling:top:2:next", { messageId: id });
    assert.match(textOf(lastMessage(third)), /\*\*23\.\*\* Member 23/);
    assert.deepEqual(components(lastMessage(third)).map(component => component.disabled ?? false), [false, true, true]);
    // Past the end: the last page.
    assert.match(textOf(lastMessage(await rig.click("leveling:top:9", { messageId: id }))), /\*\*21\.\*\* Member 21/);
    const elsewhere = await rig.command("leaderboard", {}, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(textOf(lastMessage(elsewhere)), /\*\*1\.\*\* Elsewhere · Level 0 · 99,999 XP/);
    assert.match(textOf(lastMessage(elsewhere)), /1 member with XP/);
    rig.exec("update leveling_members set xp = 1300 where guild_id = ? and user_id = ?", IDS.guildB, IDS.ada);
    const rank = await rig.command("rank", {}, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(textOf(lastMessage(rank)), /\*\*Level 5\*\* · Rank #1[\s\S]*150 \/ 475 XP[\s\S]*1,300 XP in all/);
    const none = await rig.command("rank", { member: IDS.bo });
    assert.match(textOf(lastMessage(none)), /Bo[\s\S]*No XP yet/);
  } finally { rig.close(); }
});

test("assembling: needs first, then by order; combos open; unknown ids and loops are problems; NOTES.md lists settings", async () => {
  const catalog: CatalogEntry[] = [
    { id: "leveling", title: "Leveling", summary: "XP", needs: [], kind: "module", order: 50 },
    { id: "moderation", title: "Moderation", summary: "Mod", needs: ["logs"], kind: "module", order: 10 },
    { id: "logs", title: "Logs", summary: "Logs", needs: [], kind: "module", order: 90 },
    { id: "community", title: "Community", summary: "All of it", needs: [], kind: "combo", modules: ["leveling", "moderation"] },
    { id: "a", title: "A", summary: "", needs: ["b"], kind: "module" },
    { id: "b", title: "B", summary: "", needs: ["a"], kind: "module" },
  ];
  assert.deepEqual(resolveModules(["community"], catalog).modules.map(entry => entry.id), ["logs", "moderation", "leveling"]);
  assert.deepEqual(resolveModules(["leveling", "nope"], catalog).problems, ["No template \"nope\": the catalog has leveling, moderation, logs, community, a, b"]);
  assert.match(resolveModules(["a"], catalog).problems[0]!, /in a loop: a → b → a/);
  const { files, problems } = await assembleTemplate(["leveling"]);
  assert.deepEqual(problems, []);
  assert.match(files["bot.ts"]!, /import leveling from "\.\/lib\/leveling\/index\.ts";\n\nconst bot = compose\(\[leveling\]\);/);
  assert.match(files["NOTES.md"]!, /\*\*Leveling\*\* \(`lib\/leveling\/`\): XP for chatting/);
  assert.match(files["NOTES.md"]!, /Settings \(\/settings\): Level-up messages, Level-up message, XP cooldown/);
  assert.match(files["NOTES.md"]!, /Commands: `level rank`, `level leaderboard`/);
  assert.ok(files["lib/core/README.md"] && files["lib/leveling/README.md"]);
});

test("adding a module: new files only, a changed file is a conflict left alone, bot.ts rewritten only while it is as generated", async () => {
  const core = (await assembleTemplate([])).files;
  const plain = await addModules(core, ["leveling"]);
  assert.deepEqual(plain.conflicts, []);
  assert.deepEqual(plain.added, ["leveling"]);
  assert.ok(plain.files["lib/leveling/index.ts"] && !plain.files["lib/core/index.ts"], "core is there already");
  assert.equal(plain.botTs.rewritten, true);
  assert.equal(plain.files["bot.ts"], botTs(["leveling"]));
  assert.match(plain.notes, /\*\*Leveling\*\*/);
  const edited = { ...core, "bot.ts": core["bot.ts"]!.replace("compose([])", "compose([extras])"), "lib/core/text.ts": "// mine\n" };
  const added = await addModules(edited, ["leveling"]);
  assert.equal(added.botTs.rewritten, false);
  assert.equal(added.files["bot.ts"], undefined);
  assert.deepEqual(added.botTs.imports, ['import leveling from "./lib/leveling/index.ts";']);
  assert.deepEqual(added.botTs.compose, ["leveling"]);
  assert.deepEqual(added.conflicts, ["lib/core/text.ts"]);
  assert.equal(added.files["lib/core/text.ts"], undefined);
  // Already there: nothing to add.
  const again = await addModules({ ...core, ...plain.files }, ["leveling"]);
  assert.deepEqual([again.added, Object.keys(again.files), again.conflicts], [[], [], []]);
});

test("compose refuses at load (so check says so): one command in two modules (same group and name), naming both; staff checks need no roles flag", { skip, timeout: 60_000 }, async () => {
  const clash = `import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", manifest: { commands: [{ name: "rank", group: "level", description: "Mine" }] }, async command() {} });`;
  const checked = await checkBot(await withProbe(["leveling"], clash), { pool });
  assert.equal(checked.ok, false);
  assert.match(checked.problems.join("\n"), /leveling and probe both have the command "level rank": rename one, or put it in the module's own group/);
  // Its own group: fine, though leveling has a rank too.
  const own = clash.replace('group: "level"', 'group: "probe"');
  assert.deepEqual((await checkBot(await withProbe(["leveling"], own), { pool })).problems, []);
  // fetchMember needs no flag, so a staff check asks servers for nothing.
  const staffless = `import { defineModule } from "../core/index.ts";
    export default defineModule({ id: "probe", title: "Probe", staff: true, async interaction() {} });`;
  const staffOnly = await checkBot(await withProbe([], staffless), { pool });
  assert.deepEqual(staffOnly.problems, []);
  assert.equal(staffOnly.manifest!.roles, undefined);
});

/** A template file's exports, run in Node (template code imports only types from camel-bots). */
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);

test("core's helpers: messages fit Discord's limits, refusals are told apart, durations and settings parse", async () => {
  const { fitMessage, classifyRefusal } = await lib("core/post.ts");
  const { parseDuration, formatDuration, fitText } = await lib("core/text.ts");
  const { cleanValue, parseTyped } = await lib("core/settings.ts");
  assert.equal(fitMessage("   "), null);
  assert.equal(fitMessage("x".repeat(2500)).length, 2000);
  assert.deepEqual(fitMessage({ content: "", embeds: [{ title: " ", fields: [{ name: "", value: "x" }, { name: "a", value: "b" }] }] }), { content: undefined, embeds: [{ title: undefined, description: undefined, footer: undefined, fields: [{ name: "a", value: "b" }] }] });
  assert.equal(fitMessage({ embeds: [{ title: "" }] }), null);
  const layout = fitMessage({ layout: [{ type: "container", components: [{ type: "text", content: "y".repeat(5000) }, { type: "text", content: "" }, { type: "section", text: ["", "z"], accessory: { type: "button", customId: "a:b", label: "B" } }] }] });
  const texts = layout.layout[0].components;
  assert.equal(texts.length, 2, "the empty text left out");
  assert.ok(texts[0].content.length + texts[1].text.join("").length <= 4000);
  assert.deepEqual(texts[1].text, ["…", "z"]);
  assert.equal(classifyRefusal(NOT_ADDED), "not_added");
  assert.equal(classifyRefusal("the bot's Discord app lacks the Send Messages permission here"), "no_permission");
  assert.equal(classifyRefusal("Discord POST /channels/1/messages failed: 403 (50001) Missing Access"), "no_access");
  assert.equal(classifyRefusal("Discord POST /channels/1/messages failed: 404 (10003) Unknown Channel"), "gone");
  assert.equal(classifyRefusal("invalid message: content is over 2000 characters"), "invalid");
  assert.equal(classifyRefusal("slow down: a bot can make 200 Discord actions per 10 s"), "busy");
  assert.equal(classifyRefusal("Discord POST /channels/1/messages failed: 502"), "busy");
  assert.deepEqual(["10m", "2h 30m", "1d", "90s", "1 week", "5", "soon", ""].map(parseDuration), [600_000, 9_000_000, 86_400_000, 90_000, 604_800_000, 300_000, null, null]);
  assert.deepEqual([0, 45_000, 9_000_000, 90_061_000].map(formatDuration), ["0s", "45s", "2h 30m", "1d 1h"]);
  assert.equal(fitText("one two three four five", 16), "one two three…");
  assert.equal(fitText("one two three four five", 12), "one two thr…");
  const number = { kind: "number", label: "N", default: 1, min: 1, max: 10, integer: true };
  assert.deepEqual([cleanValue(number, 5), cleanValue(number, 11), cleanValue(number, 2.5), cleanValue(number, "5")], [5, undefined, undefined, undefined]);
  assert.deepEqual(parseTyped(number, "1,0"), { value: 10 });
  assert.deepEqual(parseTyped(number, ""), { value: 1 });
  assert.deepEqual(cleanValue({ kind: "roles", label: "R" }, [IDS.roleA, IDS.roleA, "nope"]), undefined);
  assert.deepEqual(cleanValue({ kind: "roles", label: "R" }, [IDS.roleA, IDS.roleA]), [IDS.roleA]);
  assert.deepEqual(cleanValue({ kind: "choice", label: "C", default: "a", choices: { a: "A", b: "B" } }, "c"), undefined);
});

test("leveling's math: MEE6's curve, and which reward roles a level keeps", async () => {
  const { progress, xpForLevel, levelFor } = await lib("leveling/xp.ts");
  const { rolesFor, roleChanges } = await lib("leveling/rewards.ts");
  assert.deepEqual([xpForLevel(1), xpForLevel(5), xpForLevel(10)], [100, 1150, 4675]);
  assert.deepEqual(progress(1300), { level: 5, into: 150, needed: 475 });
  assert.equal(levelFor(99), 0);
  const rewards = [{ level: 1, role_id: "a" }, { level: 5, role_id: "b" }, { level: 10, role_id: "c" }];
  assert.deepEqual(rolesFor(rewards, 7, "stack"), ["a", "b"]);
  assert.deepEqual(rolesFor(rewards, 7, "replace"), ["b"]);
  assert.deepEqual(roleChanges(rewards, rewards, 4, 10, "replace"), { give: ["c"], take: ["a"] });
  assert.deepEqual(roleChanges(rewards, rewards, 10, 0, "stack"), { give: [], take: ["a", "b", "c"] });
  // With their roles known, what they really have counts: nothing given twice.
  assert.deepEqual(roleChanges(rewards, rewards, 0, 5, "stack", ["a", "x"]), { give: ["b"], take: [] });
});

const STAFF_PROBE = `import { defineModule, card, privately } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe", staff: true,
  manifest: { roles: true, commands: [{ name: "panel", group: "probe", description: "A staff button" }, { name: "daily", group: "probe", description: "Once a day" }] },
  async command(event, ctx, core) {
    if (event.name === "daily") {
      const wait = await core.cooldown(event.guild ?? "", event.user.id, "daily", 86_400_000);
      await ctx.reply(privately(wait ? "wait " + wait : "claimed, with " + core.timeLeft() + " ms left"));
      return;
    }
    await ctx.reply(card({ title: "Staff only", rows: [{ type: "row", components: [{ type: "button", customId: "probe:staff", label: "Do it" }] }] }));
  },
  async interaction(event, ctx, core) {
    const ok = await core.isStaff(event.guild ?? "", event.user.id);
    await ctx.reply(privately(ok ? "done" : "staff only"));
  },
});`;

test("staff buttons check the staff roles from /settings' General page (or the owner); cooldowns say how long is left", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(await withProbe([], STAFF_PROBE), pool);
  try {
    const general = await rig.command("settings");
    assert.match(textOf(lastMessage(general)), /⚙️ General[\s\S]*Staff roles\*\*: None/);
    const bo = { id: IDS.bo, name: "Bo" };
    const panel = await rig.command("panel");
    const id = rig.lastMessageId(panel);
    // Ada owns the test server; Bo has no staff role yet.
    assert.match(textOf(lastMessage(await rig.click("probe:staff", { messageId: id, user: bo }))), /staff only/);
    await rig.click("core:s:set:core:staffRoles", { messageId: rig.lastMessageId(general), values: [IDS.roleB] });
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    assert.match(textOf(lastMessage(await rig.click("probe:staff", { messageId: id, user: bo }))), /done/);
    const first = textOf(lastMessage(await rig.command("daily")));
    const left = Number(/with (\d+) ms left/.exec(first)?.[1]);
    assert.ok(left > 20_000 && left <= 24_000, first);
    assert.match(textOf(lastMessage(await rig.command("daily"))), /wait 8[0-9]{7}/);
    assert.match(textOf(lastMessage(await rig.command("daily", {}, { user: bo }))), /claimed/);
  } finally { rig.close(); }
});
