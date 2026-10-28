// The welcome template (templates/lib/welcome/): it checks clean, and its main paths run through the real runtime as a
// preview runs a bot (tests/template-harness.ts): the welcome card and its placeholders, roles on joining (and through
// the queue), DMs and goodbyes, role pickers and their refusals, `welcome test`, servers apart; and a bot of tickets,
// welcome and leveling working together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const WELCOME = "200000000000000041";
const dee = { id: "300000000000000004", name: "Dee" };
const bo = { id: IDS.bo, name: "Bo" };
/** What the test server's Discord says when the bot's role is below the one it gives (src/discord/host.ts). */
const BELOW = "Discord won't let the bot give a role: its app needs the Manage Roles permission in this server, and its app's highest role must be above the member's (and above any role it gives, takes or edits)";
const SLOW = "slow down: a bot can make 30 moderation actions per 60 s";

const setWelcome = (rig: TemplateRig, guild: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
const sends = (run: Run, channel?: string) => run.calls.filter(call => call.method === "send" && (channel === undefined || call.args[0] === channel));
const notes = (run: Run) => run.actions.flatMap(action => (action.type === "discord" ? [action.note.replace(/ \(a preview changes nothing in Discord\)$/, "")] : []));
const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole").map(call => `${call.method} ${call.args[1]} ${call.args[2]}`);
const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
/** Welcome with its DM turned on in code (WELCOME_DM, config.ts), as its README says. */
async function withDm(): Promise<Record<string, string>> {
  const { files } = await assembleTemplate(["welcome"]);
  const config = files["lib/welcome/config.ts"]!;
  assert.match(config, /export const WELCOME_DM: boolean = false;/);
  return { ...files, "lib/welcome/config.ts": config.replace("export const WELCOME_DM: boolean = false;", "export const WELCOME_DM: boolean = true;") };
}
const queued = (rig: TemplateRig, kind: string) => rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'welcome' and kind = ?", kind)[0]!.n;

test("welcome, alone and composed with tickets and leveling, checks clean: no problems, no warnings; sizes and times", { skip, timeout: 120_000 }, async () => {
  for (const ids of [["welcome"], ["tickets", "welcome", "leveling"]]) {
    const { files, problems } = await assembleTemplate(ids);
    assert.deepEqual(problems, [], ids.join("+"));
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids.join("+")}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids.join("+")}: warnings`);
    const budget = checked.commands!;
    assert.ok(budget.characters <= budget.limits.characters && budget.top <= budget.limits.top, JSON.stringify(budget));
    assert.equal(checked.manifest?.members, true);
    console.log(JSON.stringify({ template: ids.join("+"), files: Object.keys(files).length, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, typecheckMs: checked.typecheckMs, commands: { total: budget.total, top: budget.top, characters: budget.characters }, handlers: checked.handlers }));
  }
});

test("welcome: a join gets the card with its placeholders, the channels to start in and their picture; bots get nothing; DMs (opt-in in code) and goodbyes when on", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["welcome"], pool);
  let dmRig: TemplateRig | undefined;
  try {
    // The DM is off in code: the manifest asks for no Manage Messages, and /settings has no DM settings.
    assert.equal(rig.version.manifest.messages, undefined);
    assert.doesNotMatch(textOf(lastMessage(await rig.command("settings"))), /Welcome DM/);
    // No channel set and no system channel: nothing posted, and /settings says why.
    const nowhere = await rig.member("join", { user: dee });
    ok(nowhere);
    assert.deepEqual(sends(nowhere), []);
    assert.match(textOf(lastMessage(await rig.command("settings"))), /⚙️ Welcome[\s\S]*⚠️ \*\*welcome\*\*[^\n]*No welcome channel/);

    setWelcome(rig, IDS.guildA, { channel: WELCOME, guide: [IDS.general, IDS.spam] });
    const joined = await rig.member("join", { user: dee });
    ok(joined);
    const [card] = sends(joined, WELCOME);
    const text = textOf(card!.args[1]);
    // The test server: "Test server", Ada, Bo, Cy and Dee.
    assert.match(text, /## Welcome, Dee!\nWelcome to \*\*Test server\*\*, <@300000000000000004>! We're glad you're here\./);
    assert.match(text, /\*\*Start here:\*\* <#200000000000000001> · <#200000000000000003>/);
    assert.match(text, /-# You're member #4/);
    assert.match(JSON.stringify(card!.args[1]), /"thumbnail","url":"https:\/\/cdn\.discordapp\.com\/embed\/avatars\/4\.png"/);
    assert.deepEqual(notes(joined), [], "no DM, no roles");
    // An app joining: nothing at all.
    const app = await rig.member("join", { user: { id: "300000000000000009", name: "Some Bot" }, bot: true });
    assert.deepEqual(app.calls, []);

    // The server's own message, a DM, a goodbye; names written as shown, not as markdown. With the DM off in code, a
    // stored Welcome DM setting sends none.
    const values = { channel: WELCOME, message: "Hi {user} ({name}) in {server}: #{count}. {unknown} stays.", dm: true, goodbye: true };
    setWelcome(rig, IDS.guildA, values);
    const starred = { id: "300000000000000005", name: "*Star*" };
    const again = await rig.member("join", { user: starred });
    assert.match(textOf(sends(again, WELCOME)[0]!.args[1]), /Hi <@300000000000000005> \(\\\*Star\\\*\) in Test server: #4\. \{unknown\} stays\./);
    assert.deepEqual(notes(again), [], "no DM: off in code");
    const left = await rig.member("leave", { user: starred });
    assert.deepEqual(sends(left).map(call => [call.args[0], call.args[1]]), [[WELCOME, "👋 **\\*Star\\*** left the server. We're 4 now."]]);

    // Turned on in code: the manifest asks for Manage Messages, /settings shows it, and the server's setting DMs.
    dmRig = await TemplateRig.start(await withDm(), pool);
    assert.equal(dmRig.version.manifest.messages, true);
    assert.match(textOf(lastMessage(await dmRig.command("settings"))), /Welcome DM/);
    setWelcome(dmRig, IDS.guildA, values);
    const dmed = await dmRig.member("join", { user: starred });
    assert.deepEqual(notes(dmed), ["Sent *Star* a DM: “Welcome to Test server, \\*Star\\*! Say hi in the server when you're ready.”"]);
  } finally { rig.close(); dmRig?.close(); }
});

test("welcome: roles on joining go at once, then through the queue once Discord says slow down; refusals show in /settings", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["welcome"], pool);
  try {
    await rig.command("help");
    setWelcome(rig, IDS.guildA, { channel: WELCOME, autoRoles: [IDS.roleA, IDS.roleB] });
    const first = await rig.member("join", { user: dee });
    assert.deepEqual(roleCalls(first), [`addRole ${dee.id} ${IDS.roleA}`, `addRole ${dee.id} ${IDS.roleB}`]);
    assert.ok(first.calls.findIndex(call => call.method === "addRole") < first.calls.findIndex(call => call.method === "send"), "roles before the card");

    // Many at once: the cap reached, this member's roles wait in the queue, and the next joins go behind them.
    rig.refuseRoles.set(IDS.roleA, SLOW);
    const capped = await rig.member("join", { user: { id: "300000000000000006", name: "Eve" } });
    ok(capped);
    assert.equal(sends(capped, WELCOME).length, 1, "the card still goes");
    assert.equal(queued(rig, "role"), 2);
    rig.refuseRoles.delete(IDS.roleA);
    const behind = await rig.member("join", { user: { id: "300000000000000007", name: "Fay" } });
    assert.deepEqual(roleCalls(behind), [], "in line, not at once");
    assert.equal(queued(rig, "role"), 4);
    // The second add leaves core's drain where the first set it (lib/core/queue.ts): its alarm drains them all.
    const drained = (await rig.alarm())!;
    ok(drained);
    assert.deepEqual(roleCalls(drained), [
      `addRole 300000000000000006 ${IDS.roleA}`, `addRole 300000000000000006 ${IDS.roleB}`, `addRole 300000000000000007 ${IDS.roleA}`, `addRole 300000000000000007 ${IDS.roleB}`,
    ]);
    assert.equal(queued(rig, "role"), 0);

    // The bot's role below one: the others are still given, and staff see why in /settings.
    rig.refuseRoles.set(IDS.roleB, BELOW);
    const refused = await rig.member("join", { user: { id: "300000000000000008", name: "Gus" } });
    ok(refused);
    assert.equal(queued(rig, "role"), 0, "not retried: retrying won't fix it");
    const panel = await rig.command("settings");
    assert.match(textOf(lastMessage(panel)), /⚠️ \*\*auto-roles\*\*[^\n]*The bot can't give or take <@&400000000000000002>: it needs the Manage Roles permission, and its own role must be above/);
  } finally { rig.close(); }
});

test("welcome: role pickers: posted with their roles found or made; buttons toggle, a single select swaps; refusals explained; servers apart", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["welcome"], pool);
  try {
    // The first picker (pings): none of its roles is in the test server, so the bot makes them.
    const posted = await rig.command("role-panel");
    ok(posted);
    assert.deepEqual(notes(posted), ["Made role Announcements", "Made role Events", "Made role Giveaways"]);
    assert.match(textOf(lastMessage(posted)), /Posted \*\*🔔 Pick your pings\*\* with 3 roles\. I made Announcements, Events and Giveaways/);
    const picker = sends(posted, IDS.general)[0]!.args[1];
    const buttons = components(picker);
    assert.equal(buttons.length, 3);
    const [announce, events] = buttons.map(button => String(button.customId).split(":")[2]!);
    const pickerId = (posted.actions.find(action => action.type === "send") as { id: string }).id;

    // Bo clicks Announcements, then Events, then Announcements again.
    const one = await rig.click(`welcome:role:${announce}`, { messageId: pickerId, user: bo });
    assert.deepEqual(roleCalls(one), [`addRole ${IDS.bo} ${announce}`]);
    assert.ok(one.actions.at(-1)!.type === "reply" && (one.actions.at(-1) as { message: { ephemeral?: boolean } }).message.ephemeral);
    assert.match(textOf(lastMessage(one)), new RegExp(`Gave you <@&${announce}>\\.`));
    await rig.click(`welcome:role:${events}`, { messageId: pickerId, user: bo });
    const off = await rig.click(`welcome:role:${announce}`, { messageId: pickerId, user: bo });
    assert.deepEqual(roleCalls(off), [`removeRole ${IDS.bo} ${announce}`]);
    assert.match(textOf(lastMessage(off)), new RegExp(`Took away <@&${announce}>\\.`));
    assert.deepEqual([...rig.roles.get(IDS.bo)!], [events]);

    // The colors picker: a select, one at a time.
    const colors = await rig.command("role-panel", { panel: "colors" });
    const select = components(sends(colors, IDS.general)[0]!.args[1])[0]!;
    assert.deepEqual([select.customId, select.min, select.max], ["welcome:roles", 0, 1]);
    const [red, green] = (select.options as Array<{ value: string; label: string }>).map(option => option.value);
    assert.deepEqual((select.options as Array<{ label: string }>).map(option => option.label), ["🔴 Red", "🟢 Green", "🔵 Blue"]);
    const colorsId = (colors.actions.find(action => action.type === "send") as { id: string }).id;
    assert.deepEqual(roleCalls(await rig.click("welcome:roles", { messageId: colorsId, values: [red!], user: bo })), [`addRole ${IDS.bo} ${red}`]);
    const swapped = await rig.click("welcome:roles", { messageId: colorsId, values: [green!], user: bo });
    assert.deepEqual(roleCalls(swapped), [`addRole ${IDS.bo} ${green}`, `removeRole ${IDS.bo} ${red}`]);
    assert.match(textOf(lastMessage(swapped)), new RegExp(`Gave you <@&${green}>\\. Took away <@&${red}>\\.`));
    // A refusal: said to them, nothing taken, shown to staff; the pings picker's role untouched by the colors one.
    rig.refuseRoles.set(red!, BELOW);
    const refused = await rig.click("welcome:roles", { messageId: colorsId, values: [red!], user: bo });
    ok(refused);
    assert.deepEqual(roleCalls(refused), [`addRole ${IDS.bo} ${red}`]);
    assert.match(textOf(lastMessage(refused)), new RegExp(`The bot can't give or take <@&${red}>: it needs the Manage Roles permission, and its own role must be above <@&${red}> \\(Server Settings > Roles: drag the bot's role up\\)\\. Tell the staff`));
    assert.deepEqual([...rig.roles.get(IDS.bo)!].sort(), [events, green].sort());
    assert.match(textOf(lastMessage(await rig.command("settings"))), /⚠️ \*\*role-picker\*\*/);
    rig.refuseRoles.set(green!, SLOW);
    assert.match(textOf(lastMessage(await rig.click("welcome:roles", { messageId: colorsId, values: [], user: bo }))), /Discord is busy: try again in a minute/);

    // A message that isn't a picker (or another server's): said so, nothing changed.
    const stray = await rig.click(`welcome:role:${announce}`, { messageId: "900000000000000123", user: bo });
    assert.match(textOf(lastMessage(stray)), /This role picker isn't in use any more/);
    const elsewhere = await rig.click(`welcome:role:${announce}`, { messageId: pickerId, user: bo, guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.deepEqual(roleCalls(elsewhere), []);
  } finally { rig.close(); }
});

test("welcome: a picker's roles are found by name, any case, before any is made; `welcome test` previews the card privately; servers apart", { skip, timeout: 60_000 }, async () => {
  // The DM on in code (so `welcome test` says it sends one).
  const files = await withDm();
  const config = files["lib/welcome/config.ts"]!;
  assert.match(config, /\{ name: "Announcements", emoji: "📢" \}/);
  // The builder's change: the pings picker offers the server's own Member role (the test server has one).
  const rig = await TemplateRig.start({ ...files, "lib/welcome/config.ts": config.replace('{ name: "Announcements", emoji: "📢" }', '{ name: "member", emoji: "📢" }') }, pool);
  try {
    const posted = await rig.command("role-panel");
    assert.deepEqual(notes(posted), ["Made role Events", "Made role Giveaways"]);
    assert.equal(components(sends(posted)[0]!.args[1])[0]!.customId, "welcome:role:100000000000000012");

    setWelcome(rig, IDS.guildA, { channel: WELCOME, autoRoles: [IDS.roleA], dm: true });
    const preview = await rig.command("test", {}, { user: bo, permissions: ["manageServer"] });
    ok(preview);
    const reply = preview.actions.at(-1)!;
    assert.ok(reply.type === "reply" && reply.message.ephemeral);
    assert.deepEqual(sends(preview), [], "posted nowhere");
    const text = textOf(lastMessage(preview));
    assert.match(text, /## Welcome, Bo!\nWelcome to \*\*Test server\*\*, <@300000000000000002>!/);
    assert.match(text, /-# Preview: new members get this in <#200000000000000041>\. They also get <@&400000000000000001>\. And a DM\./);
    // Guild B has its own settings: none yet, so the server's system channel (a preview's: the command's channel), no roles.
    const other = await rig.command("test", {}, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(textOf(lastMessage(other)), /-# Preview: new members get this in <#200000000000000011>\.$/);
    const join = await rig.member("join", { user: dee, guild: IDS.guildB });
    assert.deepEqual(sends(join), []);
    assert.deepEqual(roleCalls(join), []);
  } finally { rig.close(); }
});

test("tickets, welcome and leveling in one bot: a join, a ticket, XP and /settings all work together", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["tickets", "welcome", "leveling"], pool);
  try {
    await rig.command("help");
    setWelcome(rig, IDS.guildA, { channel: WELCOME });
    assert.equal(sends(await rig.member("join", { user: dee }), WELCOME).length, 1);
    const panel = await rig.command("panel");
    const opened = await rig.click("tickets:open:support", { messageId: (panel.actions.find(action => action.type === "send") as { id: string }).id, user: dee });
    ok(opened);
    assert.match(notes(opened)[0]!, /Made a private thread “support-1”/);
    await rig.message("hello in general", { user: dee });
    assert.ok(rig.query<{ xp: number }>("select xp from leveling_members where guild_id = ? and user_id = ?", IDS.guildA, dee.id)[0]!.xp > 0);
    const settings = textOf(lastMessage(await rig.command("settings")));
    const pages = components(lastMessage(await rig.command("settings"))).find(component => component.customId === "core:s:go")!;
    assert.deepEqual((pages.options as Array<{ value: string }>).map(option => option.value), ["core", "welcome", "leveling", "tickets"]);
    assert.match(settings, /⚙️ General/);
    const help = textOf(lastMessage(await rig.command("help")));
    assert.match(help, /### Welcome[\s\S]*`welcome test`[\s\S]*### Leveling[\s\S]*### Tickets[\s\S]*`ticket panel`/);
  } finally { rig.close(); }
});

/** A template file's exports, run in Node (template code imports only types from camel-bots). */
const lib = (path: string) => import(new URL(`../templates/lib/${path}`, import.meta.url).href);

test("welcome's role plan: a button toggles (single takes the others), a select sets the picker's roles, nothing else is touched", async () => {
  const { planRoles } = await lib("welcome/roles.ts");
  const many = { message_id: "m", panel: "pings", choice: "multiple", roles: ["a", "b", "c"] };
  const one = { ...many, choice: "single" };
  assert.deepEqual(planRoles(many, ["x", "a"], ["b"], false), { give: ["b"], take: [] });
  assert.deepEqual(planRoles(many, ["x", "a"], ["a"], false), { give: [], take: ["a"] });
  assert.deepEqual(planRoles(one, ["x", "a"], ["b"], false), { give: ["b"], take: ["a"] });
  assert.deepEqual(planRoles(one, ["x", "a"], ["z"], false), { give: [], take: [] });
  assert.deepEqual(planRoles(many, ["x", "a", "b"], ["b", "c", "z"], true), { give: ["c"], take: ["a"] });
  assert.deepEqual(planRoles(one, ["a"], ["b", "c"], true), { give: ["b"], take: ["a"] });
  assert.deepEqual(planRoles(many, ["a", "x"], [], true), { give: [], take: ["a"] });
});
