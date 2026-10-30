// Critic round 1: day one for welcome, a 20-member friend server and a 50,000-member public one, printing what
// owners and members see (SEE) and what goes wrong (FINDING). Run from the module's worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a76e09a9d16b4d312";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { RecordingDiscordHost } = await import(`${W}/src/app/preview.ts`);
const { assembleTemplate, botTs } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, textOf, components, lastMessage } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());
const A = IDS.guildA;
const WELCOME = "200000000000000041", ROLES = "200000000000000042", RULES = "200000000000000044", LOG = "200000000000000045", START = "200000000000000047";
const world = { members: 20, channels: [] as Array<{ id: string; name: string }> };
{
  const host = RecordingDiscordHost.prototype as any;
  const getServer = host.getServer;
  host.getServer = async function (this: unknown, ...args: unknown[]) {
    const server = await getServer.apply(this, args);
    return { ...server, name: "Cozy Corner", members: world.members, systemChannel: WELCOME, icon: "https://cdn.example.com/icon.png" };
  };
  host.listChannels = async function () {
    return world.channels.map((c, position) => ({ id: c.id, guild: A, name: c.name, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
}
const see = (label: string, message: unknown) => console.log(`SEE ${label}:\n${typeof message === "string" ? message : textOf(message)}\n  buttons: ${JSON.stringify(components(message).filter((c: any) => c.type === "button" || c.type === "select" || c.type === "roleSelect" || c.type === "channelSelect").map((c: any) => `${c.emoji ?? ""}${c.label ?? c.placeholder}${c.disabled ? " (off)" : ""}`))}`);
const sent = (run: any, channel?: string) => run.calls.filter((c: any) => c.method === "send" && (channel === undefined || c.args[0] === channel)).map((c: any) => c.args[1]);
const sentIds = (run: any, channel: string) => run.actions.flatMap((a: any) => (a.type === "send" && a.channel === channel ? [a.id] : []));
const edits = (run: any) => run.calls.filter((c: any) => c.method === "edit").map((c: any) => c.args[2]);
const replyId = (run: any) => [...run.actions].reverse().find((a: any) => a.type === "reply")?.id;
const who = (n: number, name: string) => ({ id: `3000000000000003${String(n).padStart(2, "0")}`, name });
async function fire(rig: any, ...kinds: string[]) {
  for (const kind of kinds) rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  return rig.alarm();
}
const RAIDER = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "raider", title: "Raider",
  manifest: { commands: [{ name: "raid", group: "raider", description: "Raid mode", options: [{ name: "on", description: "On", type: "boolean", required: true }] }] },
  async command(event, ctx, core) {
    if (event.options.on) await core.raid.start(event.guild ?? "", { by: "raider", reason: "a test", force: true });
    else await core.raid.end(event.guild ?? "", event.user.id);
    await ctx.reply({ content: "ok", ephemeral: true });
  },
});`;

test("a 20-member friend server: nothing set up, then two minutes of setup", { timeout: 180_000 }, async () => {
  world.members = 20;
  world.channels = [{ id: RULES, name: "rules" }, { id: IDS.general, name: "general" }, { id: ROLES, name: "roles" }];
  const rig = await TemplateRig.start(["welcome"], pool);
  try {
    await rig.command("help");
    const cy = { id: IDS.cy, name: "Cy" };
    const first = await rig.member("join", { user: cy });
    see("1. Cy joins, nothing set up (system channel)", sent(first, WELCOME)[0]);
    const setup = await rig.command("welcome setup", {}, { channel: START });
    const panel = lastMessage(setup) as any;
    see("2. /welcome setup, the preview", panel.layout[0]);
    see("2. /welcome setup, the checklist", panel.layout[1]);
    const id = replyId(setup);
    const guide = await rig.click("welcome:su:guide", { messageId: id, values: [RULES, IDS.general, ROLES], channel: START });
    see("3. guide picked", (lastMessage(guide) as any).layout?.[0] ?? lastMessage(guide));
    await rig.click("welcome:su:rules", { messageId: id, channel: START });
    const common = await rig.click("welcome:ru:common", { messageId: id, channel: START });
    see("4. Start from common rules", lastMessage(common));
    const menus = await rig.click("welcome:su:menus", { messageId: id, channel: START });
    const list = replyId(menus);
    const colors = await rig.click("welcome:mn:new", { messageId: list, values: ["colors"], channel: ROLES });
    see("5. New menu from Colors", lastMessage(colors));
    const menuId = String(components(lastMessage(colors)).find((c: any) => String(c.customId).endsWith(":post"))!.customId).split(":")[2];
    const posted = await rig.click(`welcome:mb:${menuId}:post`, { messageId: list, channel: ROLES });
    see("6. the posted Colors menu in #roles", sent(posted, ROLES)[0]);
    const start = await rig.click("welcome:su:start", { messageId: id, channel: START });
    see("7. the Start here card", sent(start, START)[0]);
    see("7. its notice", lastMessage(start));
    const testRun = await rig.click("welcome:su:test", { messageId: id, channel: START });
    see("8. Send a test", sent(testRun, WELCOME)[0]);
    // Dee joins a minute later: their own card.
    rig.exec("update welcome_state set data = json_set(data, '$.lastCard', 0)");
    const dee = who(4, "Dee 🌸");
    const deeRun = await rig.member("join", { user: dee });
    const card = sent(deeRun, WELCOME)[0];
    see("9. Dee joins after setup", card);
    const cardId = sentIds(deeRun, WELCOME)[0];
    const hi = await rig.click("welcome:hi", { messageId: cardId, channel: WELCOME, user: { id: IDS.bo, name: "Bo" } });
    see("10. Bo presses Say hi (private reply)", lastMessage(hi));
    see("10. the card's foot after", edits(hi)[0]);
    const tour = await rig.click("welcome:tour:0", { messageId: cardId, channel: WELCOME, user: dee });
    see("11. Dee presses Pick your roles", lastMessage(tour));
    const red = components(lastMessage(tour)).find((c: any) => /Red/.test(c.label))!;
    const picked = await rig.click(String(red.customId), { messageId: replyId(tour), channel: WELCOME, user: dee });
    see("11. Dee picks Red", edits(picked)[0] ?? lastMessage(picked));
    const rules = await rig.click("welcome:rules", { messageId: cardId, channel: WELCOME, user: dee });
    see("12. Dee presses Rules", lastMessage(rules));
    const settings = await rig.command("settings");
    const page = await rig.click("core:s:go:welcome:0", { messageId: replyId(settings) });
    see("13. /settings, Welcome page", lastMessage(page));
    const bye = await rig.member("leave", { user: { id: IDS.bo, name: "Bo" } });
    console.log(`SEE 14. Bo (here before the bot) leaves: sends=${sent(bye).length}`);
  } finally { rig.close(); }
});

test("a 50,000-member server: 30 joins at a peak, then a raid of 200", { timeout: 300_000 }, async () => {
  world.members = 50_000;
  const { files, modules } = await assembleTemplate(["welcome"]);
  const rig = await TemplateRig.start({ ...files, "bot.ts": botTs([...modules, "raider"]), "lib/raider/index.ts": RAIDER }, pool);
  try {
    await rig.command("help");
    rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?)", A, JSON.stringify({ logChannel: LOG, autoRoles: [IDS.roleA] }));
    let posts = 0, queries = 0, decisions = 0;
    rig.decide = async (request: any) => { decisions++; return { results: request.items.map(() => ({ answers: { unfit: { type: "noul", noul: 0.02 } } })) }; };
    for (let at = 0; at < 30; at++) {
      const run = await rig.member("join", { user: who(at, `Peak ${at}`) });
      posts += sent(run, WELCOME).length;
      queries = Math.max(queries, run.sql.length);
    }
    console.log(`SEE 30 joins: ${posts} card(s) at once, most queries in one join ${queries}, flush due in ${Math.round((rig.query("select due from core_timers where kind = 'flush'")[0].due - Date.now()) / 60_000)} min, roles queued ${rig.query("select count(*) as n from core_queue")[0].n}`);
    const flush = await fire(rig, "flush");
    see("the flush's card", sent(flush, WELCOME)[0]);
    const log = await fire(rig, "log");
    see("the join log post", sent(log, LOG)[0]);
    // A raid of 200.
    await rig.command("raider raid", { on: true });
    let raidPosts = 0, raidCalls = 0, most = 0;
    for (let at = 0; at < 200; at++) {
      const run = await rig.member("join", { user: { id: `3000000000000${String(10_000 + at)}`, name: `raider${at}` } });
      raidPosts += sent(run, WELCOME).length;
      raidCalls += run.calls.length;
      most = Math.max(most, run.sql.length);
    }
    const raidFlush = await fire(rig, "flush");
    see("the raid's card", sent(raidFlush, WELCOME)[0]);
    console.log(`SEE raid: ${raidPosts} posts during the joins, Discord calls ${raidCalls}, most queries ${most}, flush Discord calls ${raidFlush.calls.length} sql ${raidFlush.sql.length}, decisions ${decisions}`);
    const raidLog = await fire(rig, "log");
    see("the raid's join log", sent(raidLog, LOG)[0]);
    const ended = await rig.command("raider raid", { on: false });
    console.log(`SEE raid over: role jobs queued ${rig.query("select count(*) as n from core_queue where kind = 'role'")[0].n}, sql ${ended.sql.length}`);
    const endLog = await fire(rig, "log");
    see("the end-of-raid log", sent(endLog, LOG)[0] ?? "(none)");
  } finally { rig.close(); }
});
