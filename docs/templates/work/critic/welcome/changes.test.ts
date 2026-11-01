// Critic round 1: section 9 changes made the way camel-builder would, on a scratch copy of the assembled bot, guided by
// welcome's README. Each is checked (checkBot) and run. Run from the module's worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a76e09a9d16b4d312";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { RecordingDiscordHost } = await import(`${W}/src/app/preview.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, checkBot, textOf, components, lastMessage } = await import(`${W}/tests/template-harness.ts`);
const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const WELCOME = "200000000000000041";
{
  const host = RecordingDiscordHost.prototype as any;
  const getServer = host.getServer;
  host.getServer = async function (this: unknown, ...args: unknown[]) {
    return { ...(await getServer.apply(this, args)), name: "The Cafe", members: 40, systemChannel: WELCOME };
  };
}
const edit = (files: Record<string, string>, path: string, from: string | RegExp, to: string) => {
  const before = files[path]!;
  const after = before.replace(from, to);
  assert.notEqual(after, before, `${path}: ${from}`);
  files[path] = after;
};
const sent = (run: any, channel?: string) => run.calls.filter((c: any) => c.method === "send" && (channel === undefined || c.args[0] === channel)).map((c: any) => c.args[1]);
const sentIds = (run: any, channel: string) => run.actions.flatMap((a: any) => (a.type === "send" && a.channel === channel ? [a.id] : []));
const report = (name: string, checked: any) => console.log(`CHANGE ${name}: problems ${JSON.stringify(checked.problems)} warnings ${JSON.stringify(checked.warnings)} typecheck ${JSON.stringify(checked.typecheckMs)}`);

test("1 the Cafe's words + 'don't ping them'; 2 a games preset; 5 DM new members; 'delete the welcome after an hour'", { timeout: 300_000 }, async () => {
  const { files } = await assembleTemplate(["welcome"]);
  // 1 + "don't ping them" (README 1 and Also): WELCOME_TEXT, with {name} for {user}.
  edit(files, "lib/welcome/config.ts", `export const WELCOME_TEXT = "Hi {user}, make yourself at home in **{server}**. We're glad you're here!";`,
    `export const WELCOME_TEXT = "Welcome to the Cafe, {name}! Grab a coffee.";`);
  // 2 (README 2): a games preset in PRESETS.
  edit(files, "lib/welcome/config.ts", `  {
    id: "region",`, `  {
    id: "games", label: "🎮 Games", title: "🎮 What do you play?", text: "Find people to play with.", mode: "any",
    roles: [{ name: "Minecraft", emoji: "⛏️" }, { name: "Valorant", emoji: "🔫" }, { name: "Fortnite", emoji: "🪂" }],
  },
  {
    id: "region",`);
  // 5 (README 5): WELCOME_DM on, and the Welcome DM setting on by default.
  edit(files, "lib/welcome/config.ts", "export const WELCOME_DM: boolean = false;", "export const WELCOME_DM: boolean = true;");
  edit(files, "lib/welcome/settings.ts", `dm: { kind: "toggle", label: "Welcome DM", default: false,`, `dm: { kind: "toggle", label: "Welcome DM", default: true,`);
  // "Delete the welcome after an hour" (README Also: a delete timer per card in batch.ts).
  edit(files, "lib/welcome/batch.ts", "  await setCardOf(ctx, guild, now, posted.id);\n",
    "  await setCardOf(ctx, guild, now, posted.id);\n  await core.timers.set({ guild, kind: \"delete\", key: posted.id, when: 3_600_000, data: { channel } });\n");
  edit(files, "lib/welcome/index.ts", `    else if (timer.kind === "role") await delayedRoles(ctx, core, timer.guild, timer.key);`,
    `    else if (timer.kind === "role") await delayedRoles(ctx, core, timer.guild, timer.key);
    // A welcome card goes after an hour (batch.ts sets it).
    else if (timer.kind === "delete") await ctx.discord.delete(timer.key, (timer.data as { channel: string }).channel).catch(() => undefined);`);
  const checked = await checkBot(files, { pool });
  report("all four", checked);
  console.log(`CHANGE manifest: messages=${checked.manifest?.messages} mentionRoles=${checked.manifest?.mentionRoles}`);

  const rig = await TemplateRig.start(files, pool);
  try {
    await rig.command("help");
    const join = await rig.member("join", { user: { id: IDS.cy, name: "Cy" } });
    console.log(`CHANGE card: ${textOf(sent(join, WELCOME)[0]).split("\n").slice(0, 2).join(" / ")}`);
    console.log(`CHANGE DM: ${JSON.stringify(join.calls.filter((c: any) => c.method === "dm").map((c: any) => c.args))}`);
    const card = sentIds(join, WELCOME)[0];
    const due = rig.query("select key, due from core_timers where module = 'welcome' and kind = 'delete'");
    console.log(`CHANGE delete timer: ${JSON.stringify(due.map((t: any) => [t.key === card, Math.round((t.due - Date.now()) / 60_000)]))}`);
    rig.exec("update core_timers set due = ? where kind = 'delete'", Date.now() - 1);
    rig.alarms.set("core:timer", Date.now());
    const gone = await rig.alarm();
    console.log(`CHANGE after the hour: deleted ${JSON.stringify(gone.calls.filter((c: any) => c.method === "delete").map((c: any) => c.args[1] === card))}; card row kept=${rig.query("select count(*) as n from welcome_cards")[0].n}`);
    const list = await rig.command("welcome menu");
    const listId = [...list.actions].reverse().find((a: any) => a.type === "reply").id;
    const games = await rig.click("welcome:mn:new", { messageId: listId, values: ["games"] });
    console.log(`CHANGE games preset: ${textOf(lastMessage(games)).split("\n").slice(0, 6).join(" / ")}`);
    console.log(`CHANGE preset select: ${JSON.stringify(components(lastMessage(list)).find((c: any) => c.customId === "welcome:mn:new")?.options?.map((o: any) => o.label))}`);
  } finally { rig.close(); }
});
