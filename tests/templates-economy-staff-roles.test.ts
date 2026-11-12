// The economy shop never sells staff powers (templates/lib/economy/manage.ts roleProblem, shop.ts shopper): an item's
// role can't have a staff power or be one of the bot's staff roles, nor sit at or above the presser's own highest role
// (the server's owner may pick any), and a buy reads the role again, so an item set up before the check, or a role
// changed since, isn't sold. Each case runs through the real staff card and shop, as a preview runs a bot
// (tests/template-harness.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { CommandPermission, GuildRole } from "../src/types.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";
import { STAFF_POWERS } from "../templates/lib/economy/format.ts";
import { POWERS } from "../templates/lib/leveling/config.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
const MANAGER: CommandPermission[] = ["manageServer"];

/**
 * The test server's roles besides the preview's, under the bot's own (position 10): Head above Bo, Staff his highest,
 * Mods (no permissions: a staff role only by the bot's setting), one role for each staff power below him, VIP, a plain
 * role, and Verified, for verification to give. Tests change a role's permissions in place (a role given powers after
 * it went in the shop), so each test starts them again.
 */
const HEAD = "400000000000000011", STAFF = "400000000000000012", MODS = "400000000000000013", VERIFIED = "400000000000000014";
const powerRole = (power: string) => `4000000000000002${String(POWERS.indexOf(power)).padStart(2, "0")}`;
const role = (id: string, name: string, position: number, permissions: CommandPermission[] = []): GuildRole =>
  ({ id, name, position, color: 0, managed: false, permissions, mentionable: false, hoist: false });
const fresh = () => [
  role(HEAD, "Head", 8), role(STAFF, "Staff", 7), role(MODS, "Mods", 5),
  ...POWERS.map(power => role(powerRole(power), `Power ${power}`, 4, [power as CommandPermission])),
  role(IDS.roleA, "VIP", 3), role(VERIFIED, "Verified", 2),
];
let extra = fresh();
const host = RecordingDiscordHost.prototype;
const originalRoles = host.listRoles;
host.listRoles = async function (guild) { return [...await originalRoles.call(this, guild), ...extra].sort((a, b) => b.position - a.position); };
test.after(() => { host.listRoles = originalRoles; });
test.beforeEach(() => { extra = fresh(); });
const give = (id: string, permissions: CommandPermission[]) => { extra.find(found => found.id === id)!.permissions = permissions; };

function ok(run: Run | undefined): Run {
  assert.ok(run, "the event ran");
  assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
  return run;
}
const reply = (run: Run) => textOf(lastMessage(run));
const ids = (run: Run) => components(lastMessage(run)).map(component => String(component.customId));
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const balance = (rig: TemplateRig, user: string) => rig.query<{ balance: number }>("select balance from economy_members where guild_id = ? and user_id = ?", A, user)[0]?.balance ?? 0;
const item = (rig: TemplateRig, id: number) => rig.query<{ role_id: string | null; sold: number }>("select role_id, sold from economy_items where guild_id = ? and id = ?", A, id)[0]!;
const bought = (rig: TemplateRig, user: string) => rig.query("select * from economy_log where guild_id = ? and user_id = ? and kind = 'bought'", A, user).length;
const problems = (rig: TemplateRig) => rig.query<{ detail: string }>("select detail from core_problems where purpose = 'shop-roles'").map(row => row.detail).join("\n");

/** Who presses: Ada owns the server and clicks with every permission; Bo has Manage Server, and Staff as his top role. */
const as = (who: Person) => (who.id === IDS.ada ? { user: who } : { user: who, permissions: MANAGER });

/** Bo's highest role is Staff (7), as the test server's members list says. */
const startRig = async () => {
  const rig = await TemplateRig.start(["economy"], pool);
  rig.roles.set(IDS.bo, new Set([STAFF]));
  return rig;
};
/** The staff card's message id, opened by `who`. */
async function manage(rig: TemplateRig, who: Person): Promise<string> {
  const run = ok(await rig.command("coins manage", {}, as(who)));
  return rig.lastMessageId(run);
}
/** A new item through the staff card's form: its id, from the card it answers with. */
async function addItem(rig: TemplateRig, msg: string, who: Person, name: string, price: string): Promise<number> {
  const run = ok(await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields: { name, price }, ...as(who) }));
  const found = /economy:mi:(\d+):form/.exec(ids(run).join(" "));
  assert.ok(found, `the new item's card: ${reply(run)}`);
  return Number(found[1]);
}
/** The role picker on an item's Role and stock page: what the page says back. */
async function pickRole(rig: TemplateRig, msg: string, who: Person, id: number, roleId: string): Promise<string> {
  return reply(ok(await rig.click(`economy:mi:${id}:role`, { messageId: msg, values: [roleId], ...as(who) })));
}
/** The bot's staff roles (core's General setting, as /settings stores it). */
const staffRoles = (rig: TemplateRig, roles: string[]) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ staffRoles: roles }));
/** Coins the way staff give them. */
const fund = async (rig: TemplateRig, user: string, amount: number) =>
  ok(await rig.command("coins change", { action: "give", member: user, amount, reason: "Test funds" }, { user: ada }));
/** Press Buy on an item in a fresh shop card: that click, the confirm's id if one was asked, and the card's id. */
async function pressBuy(rig: TemplateRig, id: number, who: Person) {
  const shop = ok(await rig.command("coins shop", {}, { user: who }));
  const msg = rig.lastMessageId(shop);
  const click = ok(await rig.click(`economy:buy:${id}`, { messageId: msg, user: who }));
  return { shop, msg, click, confirm: ids(click).find(found => found.startsWith("economy:ok:")) };
}

test("economy's staff powers are leveling's, in Discord's words", () => {
  assert.deepEqual(Object.keys(STAFF_POWERS).sort(), [...POWERS].sort());
});

test("staff can't give an item a role with any staff power, or one that isn't below their own highest role", { skip }, async () => {
  const rig = await startRig();
  try {
    const msg = await manage(rig, bo);
    const id = await addItem(rig, msg, bo, "VIP pass", "1000");
    for (const power of POWERS) {
      const said = await pickRole(rig, msg, bo, id, powerRole(power));
      assert.match(said, new RegExp(`@Power ${power} has staff powers \\(${STAFF_POWERS[power]}\\), so the shop can't sell it\\. Pick a role without staff powers\\.`), power);
      assert.equal(item(rig, id).role_id, null, `${power}: the item keeps no role`);
    }
    // The preview's own Moderator role (kick, ban, timeout, messages, nicknames) is refused for every power it has, named.
    assert.match(await pickRole(rig, msg, bo, id, "100000000000000011"), /@Moderator has staff powers \(Manage Messages, Kick Members, Ban Members, Timeout Members and Manage Nicknames\)/);

    assert.match(await pickRole(rig, msg, bo, id, HEAD), /@Head isn't below your highest role, so you can't put it in the shop\. Pick a role below yours\./);
    assert.match(await pickRole(rig, msg, bo, id, STAFF), /@Staff isn't below your highest role/, "their own highest role is refused too");
    assert.equal(item(rig, id).role_id, null);

    // Someone with Manage Server and no role at all has nothing under them.
    rig.roles.set(IDS.bo, new Set());
    assert.match(await pickRole(rig, msg, bo, id, IDS.roleA), /@VIP isn't below your highest role/);
    assert.equal(item(rig, id).role_id, null);
  } finally { rig.close(); }
});

test("the server's owner can pick a role above their own, but still none with staff powers", { skip }, async () => {
  const rig = await startRig();
  try {
    const msg = await manage(rig, ada);
    const id = await addItem(rig, msg, ada, "Head for a day", "5000");
    for (const power of POWERS) {
      assert.match(await pickRole(rig, msg, ada, id, powerRole(power)), /has staff powers .*, so the shop can't sell it\./, power);
      assert.equal(item(rig, id).role_id, null, power);
    }
    assert.match(await pickRole(rig, msg, ada, id, HEAD), /Saved\./, "Ada holds no role, and owns the server");
    assert.equal(item(rig, id).role_id, HEAD);
    // Above the bot's own role is still the bot's refusal, owner or not.
    rig.botRole = { id: "100000000000000010", name: "camel", position: 6 };
    assert.match(await pickRole(rig, msg, ada, id, HEAD), /I can't give @Head\. My role must be above it, and I need Manage Roles\./);
  } finally { rig.close(); }
});

test("a role below the presser with no staff powers is set and sold as before", { skip }, async () => {
  const rig = await startRig();
  try {
    const msg = await manage(rig, bo);
    const id = await addItem(rig, msg, bo, "VIP pass", "1000");
    assert.match(await pickRole(rig, msg, bo, id, IDS.roleA), /Saved\./);
    assert.equal(item(rig, id).role_id, IDS.roleA);
    await fund(rig, IDS.cy, 1_500);
    const press = await pressBuy(rig, id, cy);
    assert.ok(press.confirm, `a buy asks to confirm: ${reply(press.click)}`);
    const done = ok(await rig.click(press.confirm, { messageId: press.msg, user: cy }));
    assert.match(reply(done), /✅ You bought \*\*VIP pass\*\*\. You have @VIP\. You have 🪙 500 left\./);
    assert.equal(balance(rig, IDS.cy), 500);
    assert.equal(rig.roles.get(IDS.cy)?.has(IDS.roleA), true);
    assert.equal(problems(rig), "");
  } finally { rig.close(); }
});

test("an item whose role has staff powers now isn't sold: from before the check, or given powers after it was set", { skip }, async () => {
  const rig = await startRig();
  try {
    const msg = await manage(rig, ada);
    // Set up before the check: its role written straight into the row, as a live bot's may be.
    const old = await addItem(rig, msg, ada, "Ban hammer", "1000");
    rig.exec("update economy_items set role_id = ?, role_name = ? where guild_id = ? and id = ?", powerRole("ban"), "Power ban", A, old);
    await fund(rig, IDS.cy, 5_000);

    const card = ok(await rig.command("coins shop", {}, { user: cy }));
    assert.match(reply(card), /Its role has staff powers, so it can't be bought until staff change the item\. They have been told\./);
    const shown = components(lastMessage(card)).find(component => component.customId === `economy:buy:${old}`);
    assert.equal(shown?.disabled, true, "its Buy button is off");
    const press = await pressBuy(rig, old, cy);
    assert.equal(press.confirm, undefined, "no confirm is offered");
    assert.match(reply(press.click), /Its role has staff powers/);
    assert.match(problems(rig), /@Power ban, the role of Ban hammer, has staff powers \(Ban Members\), so it can't be bought\. Give the item a role without staff powers with \/\S*manage\./);

    // Set while plain, given Administrator after the confirm was opened: the confirm reads the role again, and charges nothing.
    const vip = await addItem(rig, msg, ada, "VIP pass", "1000");
    assert.match(await pickRole(rig, msg, ada, vip, IDS.roleA), /Saved\./);
    const opened = await pressBuy(rig, vip, cy);
    assert.ok(opened.confirm, `a buy asks to confirm: ${reply(opened.click)}`);
    give(IDS.roleA, ["administrator"]);
    const refused = ok(await rig.click(opened.confirm, { messageId: opened.msg, user: cy }));
    assert.match(reply(refused), /Its role has staff powers, so it can't be bought until staff change the item\./);
    assert.equal(called(refused, "addRole").length, 0, "no role is given");
    assert.equal(rig.roles.get(IDS.cy)?.has(IDS.roleA) ?? false, false);
    assert.equal(rig.roles.get(IDS.cy)?.has(powerRole("ban")) ?? false, false);
    assert.equal(balance(rig, IDS.cy), 5_000, "nothing is charged");
    assert.equal(bought(rig, IDS.cy), 0);
    assert.equal(item(rig, vip).sold, 0);
    assert.equal(item(rig, old).sold, 0);
    assert.deepEqual(rig.query("select * from economy_inventory where guild_id = ? and user_id = ?", A, IDS.cy), []);
    assert.match(problems(rig), /@VIP, the role of VIP pass, has staff powers \(Administrator\)/);

    // Its powers taken off again, it sells.
    give(IDS.roleA, []);
    const again = await pressBuy(rig, vip, cy);
    assert.ok(again.confirm, reply(again.click));
    ok(await rig.click(again.confirm, { messageId: again.msg, user: cy }));
    assert.equal(balance(rig, IDS.cy), 4_000);
    assert.equal(rig.roles.get(IDS.cy)?.has(IDS.roleA), true);
  } finally { rig.close(); }
});

test("one of the bot's staff roles can't be put in the shop or bought, even by the owner, and sells once it isn't one", { skip }, async () => {
  const rig = await startRig();
  try {
    const msg = await manage(rig, bo);
    staffRoles(rig, [MODS]);
    const id = await addItem(rig, msg, bo, "Mod for a day", "1000");
    const refusal = /@Mods is one of the bot's staff roles, so the shop can't sell it\. Pick another role\./;
    assert.match(await pickRole(rig, msg, bo, id, MODS), refusal);
    assert.match(await pickRole(rig, msg, ada, id, MODS), refusal, "the owner too");
    assert.equal(item(rig, id).role_id, null);

    // Set up before the check: the row names Mods already.
    rig.exec("update economy_items set role_id = ?, role_name = ? where guild_id = ? and id = ?", MODS, "Mods", A, id);
    await fund(rig, IDS.cy, 3_000);
    const press = await pressBuy(rig, id, cy);
    assert.equal(press.confirm, undefined, "no confirm is offered");
    assert.match(reply(press.click), /Its role is one of the bot's staff roles, so it can't be bought until staff change the item\. They have been told\./);
    assert.match(problems(rig), /@Mods, the role of Mod for a day, is one of the bot's staff roles, so it can't be bought\. Give the item another role with \/\S*manage\./);

    // A plain role made a staff role after the confirm was opened: the confirm reads it again, and charges nothing.
    const vip = await addItem(rig, msg, bo, "VIP pass", "1000");
    assert.match(await pickRole(rig, msg, bo, vip, IDS.roleA), /Saved\./);
    const opened = await pressBuy(rig, vip, cy);
    assert.ok(opened.confirm, `a buy asks to confirm: ${reply(opened.click)}`);
    staffRoles(rig, [MODS, IDS.roleA]);
    const refused = ok(await rig.click(opened.confirm, { messageId: opened.msg, user: cy }));
    assert.match(reply(refused), /Its role is one of the bot's staff roles/);
    assert.equal(called(refused, "addRole").length, 0, "no role is given");
    assert.equal(rig.roles.get(IDS.cy)?.has(IDS.roleA) ?? false, false);
    assert.equal(balance(rig, IDS.cy), 3_000, "nothing is charged");
    assert.equal(bought(rig, IDS.cy), 0);
    assert.equal(item(rig, vip).sold, 0);

    // No longer a staff role, it sells.
    staffRoles(rig, [MODS]);
    const again = await pressBuy(rig, vip, cy);
    assert.ok(again.confirm, reply(again.click));
    ok(await rig.click(again.confirm, { messageId: again.msg, user: cy }));
    assert.equal(balance(rig, IDS.cy), 2_000);
    assert.equal(rig.roles.get(IDS.cy)?.has(IDS.roleA), true);
  } finally { rig.close(); }
});

test("a buyer whose roles give a staff power can't buy a role above their own highest, and a plain member still can", { skip }, async () => {
  const rig = await startRig();
  try {
    const msg = await manage(rig, ada);
    const head = await addItem(rig, msg, ada, "Head pass", "1000");
    assert.match(await pickRole(rig, msg, ada, head, HEAD), /Saved\./);
    const vip = await addItem(rig, msg, ada, "VIP pass", "1000");
    assert.match(await pickRole(rig, msg, ada, vip, IDS.roleA), /Saved\./);
    await fund(rig, IDS.cy, 5_000);

    // Cy opens the confirm as a plain member, then is made a mod with Kick (position 4, under Head's 8): the confirm refuses.
    const opened = await pressBuy(rig, head, cy);
    assert.ok(opened.confirm, `a buy asks to confirm: ${reply(opened.click)}`);
    rig.roles.set(IDS.cy, new Set([powerRole("kick")]));
    const refusal = /Its role is above your own highest role, and you have staff powers, so you can't buy it\./;
    const refused = ok(await rig.click(opened.confirm, { messageId: opened.msg, user: cy }));
    assert.match(reply(refused), refusal);
    assert.equal(called(refused, "addRole").length, 0, "no role is given");
    assert.equal(rig.roles.get(IDS.cy)?.has(HEAD), false);
    assert.equal(balance(rig, IDS.cy), 5_000, "nothing is charged");
    assert.equal(bought(rig, IDS.cy), 0);
    assert.equal(item(rig, head).sold, 0);
    const press = await pressBuy(rig, head, cy);
    assert.equal(press.confirm, undefined, "no confirm is offered");
    assert.match(reply(press.click), refusal);

    // A role below their highest still sells to them.
    const below = await pressBuy(rig, vip, cy);
    assert.ok(below.confirm, reply(below.click));
    ok(await rig.click(below.confirm, { messageId: below.msg, user: cy }));
    assert.equal(balance(rig, IDS.cy), 4_000);
    assert.equal(rig.roles.get(IDS.cy)?.has(IDS.roleA), true);

    // A plain member, with no role at all, buys the role above everything they have.
    rig.roles.set(IDS.bo, new Set());
    await fund(rig, IDS.bo, 1_000);
    const plain = await pressBuy(rig, head, bo);
    assert.ok(plain.confirm, reply(plain.click));
    ok(await rig.click(plain.confirm, { messageId: plain.msg, user: bo }));
    assert.equal(balance(rig, IDS.bo), 0);
    assert.equal(rig.roles.get(IDS.bo)?.has(HEAD), true);
    assert.equal(problems(rig), "", "a buyer's own refusal is no problem for staff");
  } finally { rig.close(); }
});

test("verification's Verified role can't be put in the shop", { skip }, async () => {
  const rig = await TemplateRig.start(["economy", "verification"], pool);
  try {
    const msg = await manage(rig, ada);
    rig.exec("insert into core_settings (guild, module, value) values (?, 'verification', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ verifiedRole: VERIFIED }));
    const id = await addItem(rig, msg, ada, "Skip the gate", "1000");
    assert.match(await pickRole(rig, msg, ada, id, VERIFIED), /@Verified is the role members get when they verify, so the shop can't sell it\. Pick another role\./);
    assert.equal(item(rig, id).role_id, null);
    assert.match(await pickRole(rig, msg, ada, id, IDS.roleA), /Saved\./);
    assert.equal(item(rig, id).role_id, IDS.roleA);
  } finally { rig.close(); }
});
