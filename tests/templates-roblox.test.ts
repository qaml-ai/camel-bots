// The roblox template (templates/lib/roblox/, docs/templates/roblox.md): what it does with a link, a group rank and the
// requirements, run through the real runtime as a preview runs a bot (tests/template-harness.ts). Roblox itself is the
// rig's fake (tests/templates-roblox-rig.ts): every ctx.roblox call answers from what a test says Roblox knows, the way
// roblox.md 13's test server has it, and Roblox's own words are what the fake throws to make it busy.
// Numbers in test names are the spec's acceptance scenarios (roblox.md 13).
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, lastMessage } from "./template-harness.ts";
import {
  answer, bind, bo, check, cy, DAY, drain, GROUP, HOUR, held, LOG, ok, person, pool, press, problems, queued,
  RANKS, ROLE, robloxBot, sent, server, setCore, setRoblox, skip, VERIFIED,
} from "./templates-roblox-rig.ts";

test.after(() => pool.close());

const ADA_ROLE = "100000000000000011"; // the preview's Moderator: a staff role, above Member
const ada = { id: IDS.ada, name: "Ada" };

/** The module set up as the spec's server: group 500 "Ace Military", a role for linked members, the log channels. */
const setup = (rig: Parameters<typeof setRoblox>[0], extra: Record<string, unknown> = {}, guild: string = IDS.guildA) => {
  setRoblox(rig, { group: GROUP, ready: true, linkedRole: ROLE.linked, logChannel: LOG, rankLog: RANKS, ...extra }, guild);
  rig.execIn(guild, "insert into roblox_servers (guild_id, group_name, setup_at) values (?, 'Ace Military', ?) on conflict (guild_id) do update set group_name = excluded.group_name, setup_at = excluded.setup_at", guild, Date.now());
};

test("a first link reads the account once, gives the roles its rank and the link fit, and logs it (spec 11)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    const run = await rig.command("roblox verify", {}, { user: bo });
    const said = answer(run);
    assert.match(said, /You're verified/);
    assert.match(said, /bo\\?_rbx/);
    assert.match(said, /Sergeant in \*\*Ace Military\*\*/);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    const row = person(rig, IDS.bo)!;
    assert.equal(row.status, "linked");
    assert.equal(row.roblox_id, 20);
    assert.equal(row.main_rank, 50);
    assert.match(sent(run, LOG), /linked Roblox \*\*bo\\?_rbx\*\* with Roblox's sign-in/);
    // The account is read once (its date), and their groups once, and nothing is asked of Roblox twice in the event.
    assert.deepEqual(roblox.asked("user"), ["user:20"]);
    assert.deepEqual(roblox.asked("groups"), ["groups:20"]);
  } finally { rig.close(); }
});

test("someone unlinked gets the link card, and Done with no link says so (spec 12)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    const run = await rig.command("roblox verify", {}, { user: cy });
    const said = answer(run);
    assert.match(said, /Link your Roblox account/);
    assert.match(said, /Link Roblox/);
    assert.match(JSON.stringify(lastMessage(run)), /bots\.camelai\.com\/roblox\/link/, "the card links camel's page");
    assert.match(said, /Done/);
    const done = await press(rig, cy, "roblox:me:done", run);
    assert.match(answer(done), /I can't see a linked account yet/);
    assert.deepEqual(held(rig, IDS.cy), []);
    assert.equal(roblox.links.size, 2, "the card links nobody: Ada's and Bo's links are all there are");
  } finally { rig.close(); }
});

test("relinking replaces the old account: one row, the new account read, and the log says what changed (spec 18)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    ok(await press(rig, bo));
    assert.equal(person(rig, IDS.bo)!.roblox_id, 20);
    roblox.account(21, "bo2_rbx", { days: 900 }).join(21, GROUP, 50).link(IDS.bo, 21);
    const run = await press(rig, bo);
    assert.match(answer(run), /bo2\\?_rbx/);
    assert.match(sent(run, LOG), /changed their Roblox account from \*\*bo\\?_rbx\*\* to \*\*bo2\\?_rbx\*\*/);
    const row = person(rig, IDS.bo)!;
    assert.equal(row.roblox_id, 21);
    assert.equal(row.roblox_name, "bo2_rbx");
    assert.equal(rig.query("select * from roblox_people where guild_id = ? and user_id = ?", IDS.guildA, IDS.bo).length, 1, "one row per member, not one per link");
    // The new account is read in full again (its date is what the age requirement asks about).
    assert.ok(roblox.asked("user").includes("user:21"));
  } finally { rig.close(); }
});

test("someone who unlinks loses their Roblox roles and the row forgets the account (spec 17)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    roblox.unlink(IDS.bo);
    const run = await press(rig, bo);
    assert.match(sent(run, LOG), /unlinked Roblox \*\*bo\\?_rbx\*\*/);
    assert.deepEqual(held(rig, IDS.bo), []);
    const row = person(rig, IDS.bo)!;
    assert.equal(row.status, "none");
    assert.equal(row.roblox_id, 0);
    assert.equal(row.roblox_name, "");
  } finally { rig.close(); }
});

test("with When someone unlinks = Leave them, the roles stay until staff update them, then go (spec 17)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig, { onUnlink: "keep" });
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    roblox.unlink(IDS.bo);
    const kept = await press(rig, bo);
    assert.match(sent(kept, LOG), /Their roles stay until staff update them/);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    assert.equal(person(rig, IDS.bo)!.flag, "unlinked");
    // Staff's Update is the press that takes them.
    const run = await rig.command("roblox update", { member: IDS.bo }, { user: ada });
    ok(run);
    assert.deepEqual(held(rig, IDS.bo), []);
    assert.equal(person(rig, IDS.bo)!.status, "none");
  } finally { rig.close(); }
});

test("a second member linking the same account is held, told so, and the log names who has it (spec 19)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    roblox.link(IDS.cy, 20);
    const run = await press(rig, cy);
    assert.match(answer(run), /This Roblox account is already linked to another member here/);
    assert.deepEqual(held(rig, IDS.cy), []);
    assert.match(sent(run, LOG), /already linked to <@300000000000000002>/);
    assert.equal(person(rig, IDS.cy)!.flag, "shared");
    const gate = await check(rig, IDS.cy);
    assert.equal(gate.ok, false);
    assert.equal(gate.why, "shared");
    assert.match(gate.text!, /already linked to another member here/);
  } finally { rig.close(); }
});

test("whois refuses an unknown Roblox username, and what it says of an account (spec 2)", { skip, timeout: 120_000 }, async () => {
  const { rig } = await robloxBot();
  try {
    setup(rig);
    const missing = await rig.command("roblox whois", { username: "nobody_here" }, { user: bo });
    assert.match(answer(missing), /There's no Roblox account called “nobody\\?_here”/);
    const card = await rig.command("roblox whois", { username: "bo_rbx" }, { user: cy });
    const said = answer(card);
    assert.match(said, /bo\\?_rbx/);
    assert.match(said, /Nobody here has linked this account/);
  } finally { rig.close(); }
});

test("authority: only staff update or let in another member, never themselves or the owner (spec 25, 27)", { skip, timeout: 120_000 }, async () => {
  const { rig } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    // Bo isn't staff: his update of Cy is refused before any check.
    const refused = await rig.command("roblox update", { member: IDS.cy }, { user: bo });
    assert.match(answer(refused), /Only staff can update other people/);
    assert.equal(rig.query("select * from roblox_people where user_id = ?", IDS.cy).length, 0, "nothing was checked");
    // The whois card: no buttons for Cy, staff's for Ada.
    const mine = await rig.command("roblox whois", { member: IDS.bo }, { user: cy });
    assert.doesNotMatch(answer(mine), /Update roles/);
    const staff = await rig.command("roblox whois", { member: IDS.bo }, { user: ada });
    assert.match(answer(staff), /Update roles/);
    // Bo has a staff role now: Cy's "Let in anyway" is refused to him, and so is his own.
    setCore(rig, { staffRoles: [ADA_ROLE] });
    rig.roles.set(IDS.bo, new Set([ADA_ROLE]));
    rig.exec("update roblox_people set flag = 'young', allowed_by = '' where user_id = ?", IDS.cy);
    const notStaff = await rig.click(`roblox:who:l:${IDS.cy}`, { user: cy });
    assert.match(answer(notStaff), /Only staff can do that/);
    const self = await rig.click(`roblox:who:l:${IDS.bo}`, { user: bo });
    assert.match(answer(self), /let in yourself/);
    const owner = await rig.click(`roblox:who:l:${IDS.ada}`, { user: bo });
    assert.match(answer(owner), /Nobody can let in the server's owner/);
  } finally { rig.close(); }
});

test("a member's press reads their own link only: nobody relinks another member", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    ok(await press(rig, bo));
    roblox.calls.length = 0;
    const run = await press(rig, cy);
    ok(run);
    assert.deepEqual(roblox.asked("linked"), [`linked:${IDS.cy}`], "the event's person is the only link read");
    assert.equal(person(rig, IDS.cy)!.roblox_id, 0);
    assert.equal(person(rig, IDS.bo)!.roblox_id, 20, "Bo's row is untouched");
    assert.equal(roblox.changes.length, 0);
  } finally { rig.close(); }
});

test("a bound rank gives its role, and a demotion takes it back and gives the one that fits (spec 14)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    bind(rig, { min_rank: 60, max_rank: 60, role_id: ROLE.staffSergeant });
    roblox.join(20, GROUP, 60);
    ok(await press(rig, bo));
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.staffSergeant]);
    // Demoted on Roblox to Sergeant: the role that no longer fits goes, and the one that does comes.
    roblox.join(20, GROUP, 50);
    const run = await press(rig, bo);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    assert.match(answer(run), /You got <@&400000000000000014>\. <@&400000000000000015> was taken/);
    assert.equal(person(rig, IDS.bo)!.main_rank, 50);
  } finally { rig.close(); }
});

test("the hourly sweep checks the oldest linked members and gives the role a rank changed on Roblox now fits (spec 14)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    bind(rig, { min_rank: 60, max_rank: 60, role_id: ROLE.staffSergeant });
    ok(await press(rig, bo));
    // Promoted on Roblox, and due a check (13 hours after the last one).
    roblox.join(20, GROUP, 60);
    rig.exec("update roblox_people set checked_at = ? where guild_id = ? and user_id = ?", Date.now() - 13 * HOUR, IDS.guildA, IDS.bo);
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(queued(rig).map(job => job.user), [IDS.bo], "the sweep queues, and asks Roblox nothing itself");
    assert.deepEqual(roblox.asked("groups"), ["groups:20"], "the first check's read; the sweep read nothing");
    const runs = await drain(rig);
    assert.equal(runs.length, 1);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.staffSergeant]);
    assert.match(sent(runs[0]!, RANKS), /🔄 <@300000000000000002> is now \*\*Staff Sergeant\*\* in Ace Military \(was Sergeant\)\. Changed on Roblox\./);
    const [rank] = rig.query<Record<string, string | number>>("select * from roblox_ranks where guild_id = ? order by n desc limit 1", IDS.guildA);
    assert.deepEqual([rank!.from_rank, rank!.from_name, rank!.to_rank, rank!.to_name, rank!.by], [50, "Sergeant", 60, "Staff Sergeant", ""]);
  } finally { rig.close(); }
});

test("not being in the group gives no rank roles and says so, leaving it takes them, and someone who never linked is left alone (spec 16, 20)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    // Left the group on Roblox: the rank role goes, the Role for linked members stays.
    roblox.join(20, GROUP, 0);
    const left = await press(rig, bo);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked]);
    assert.match(sent(left, LOG), /🚪 <@300000000000000002> left Ace Military on Roblox/);
    // Linked, but never in the group: no rank roles, and the card says to join it.
    roblox.account(30, "cy_rbx", { days: 400 }).link(IDS.cy, 30);
    const cyRun = await press(rig, cy);
    assert.match(answer(cyRun), /You're not in \*\*Ace Military\*\* on Roblox/);
    assert.deepEqual(held(rig, IDS.cy), [ROLE.linked]);
    // Cy never linked himself, and holds a rank role another bot gave: talking checks him and changes nothing.
    roblox.unlink(IDS.cy);
    rig.exec("delete from roblox_people where user_id = ?", IDS.cy);
    rig.roles.set(IDS.cy, new Set([ROLE.sergeant]));
    ok(await rig.message("hello", { user: cy }));
    assert.deepEqual(queued(rig).map(job => job.user), [IDS.cy]);
    const runs = await drain(rig);
    assert.deepEqual(held(rig, IDS.cy), [ROLE.sergeant], "a member who never linked is never touched");
    assert.equal(runs.length, 1);
    assert.equal(rig.query("select * from roblox_people where user_id = ?", IDS.cy)[0]!.roblox_id, 0);
  } finally { rig.close(); }
});

test("Discord's slow down on a role stops the check there, and the queue takes the rest a minute later", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    rig.refusals.set(`addRole:${ROLE.sergeant}`, "slow down: this bot gave 120 roles in 10 seconds");
    const run = await press(rig, bo);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked], "the role after the one Discord refused waits");
    assert.deepEqual(queued(rig), [{ user: IDS.bo }], "and a check of them is queued to do it");
    rig.refusals.delete(`addRole:${ROLE.sergeant}`);
    await drain(rig);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    assert.ok(roblox.asked("groups").length >= 1);
  } finally { rig.close(); }
});

test("check: ok, unlinked, young, group, banned, shared, and Roblox busy is busy, never ok (spec 22, 40)", { skip, timeout: 180_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    // ok: linked, in the group.
    const fine = await check(rig, IDS.bo);
    assert.equal(fine.ok, true);
    assert.deepEqual([fine.account!.id, fine.account!.name, fine.account!.inGroup, fine.account!.rank, fine.account!.rankName], [20, "bo_rbx", true, 50, "Sergeant"]);
    // unlinked.
    const none = await check(rig, IDS.cy);
    assert.deepEqual([none.ok, none.why], [false, "unlinked"]);
    assert.match(none.text!, /haven't linked a Roblox account/);
    // young: 12 days old, this server asks 30.
    setRoblox(rig, { minAge: 30 * DAY });
    roblox.account(30, "cy_rbx", { days: 12 }).link(IDS.cy, 30);
    const young = await check(rig, IDS.cy);
    assert.deepEqual([young.ok, young.why], [false, "young"]);
    assert.match(young.text!, /is 12 days old/);
    // group: an adult account that isn't in the group.
    setRoblox(rig, { minAge: 0, mustBeInGroup: true });
    roblox.account(31, "cy_rbx2", { days: 400 }).link(IDS.cy, 31);
    const group = await check(rig, IDS.cy);
    assert.deepEqual([group.ok, group.why], [false, "group"]);
    assert.match(group.text!, /You need to be in \*\*Ace Military\*\*/);
    // banned on Roblox.
    setRoblox(rig, { mustBeInGroup: false });
    roblox.account(32, "cy_rbx3", { days: 400, banned: true }).link(IDS.cy, 32);
    const banned = await check(rig, IDS.cy);
    assert.deepEqual([banned.ok, banned.why], [false, "banned"]);
    // the one-account rule: Bo's account 20 (Bo's row, from his press, is what knows he holds it).
    ok(await press(rig, bo));
    roblox.link(IDS.cy, 20);
    const shared = await check(rig, IDS.cy);
    assert.deepEqual([shared.ok, shared.why], [false, "shared"]);
    // Roblox busy: its limit used up, its timeout and a 5xx are all busy, and never a pass.
    const boBefore = person(rig, IDS.bo)!;
    const real = roblox.groups.bind(roblox);
    roblox.groups = async () => { throw new Error("Roblox's rate limit for groups is used up: try again in 30 s"); };
    const limited = await check(rig, IDS.bo);
    assert.deepEqual([limited.ok, limited.why], [false, "busy"]);
    assert.match(limited.text!, /Roblox is busy right now/);
    roblox.groups = async () => { throw new Error("Roblox didn't answer for groups: try again in a minute"); };
    const timedOut = await check(rig, IDS.bo);
    assert.deepEqual([timedOut.ok, timedOut.why], [false, "busy"]);
    roblox.groups = async () => { throw new Error("Roblox answered 503 for groups: try again in a minute"); };
    const fiveXX = await check(rig, IDS.bo);
    assert.deepEqual([fiveXX.ok, fiveXX.why], [false, "busy"]);
    roblox.groups = real;
    // Read only: it keeps nothing, in Roblox's row or in Discord, so the check that follows still sees the link.
    assert.equal(person(rig, IDS.cy), undefined);
    assert.equal(person(rig, IDS.bo)!.checked_at, boBefore.checked_at);
  } finally { rig.close(); }
});

test("settings: the group is read from its id, and a group Roblox doesn't have is refused, not saved", { skip, timeout: 120_000 }, async () => {
  const { rig } = await robloxBot();
  try {
    setup(rig);
    const group = JSON.parse(answer(await rig.command("probe read", { what: "group" })));
    assert.deepEqual(group, { id: GROUP, name: "Ace Military", url: "https://www.roblox.com/communities/500" });
    // Setup's form (a server not set up yet): a link to a group Roblox doesn't have is refused, and the setting stays.
    rig.exec("update roblox_servers set setup_at = 0 where guild_id = ?", IDS.guildA);
    const card = await rig.command("roblox setup");
    ok(card);
    const typed = await rig.click(`roblox:setup:gtype:${IDS.ada}`, { messageId: rig.lastMessageId(card), fields: { group: "https://www.roblox.com/communities/999999" } });
    assert.match(answer(typed), /There's no Roblox group with that link/);
    assert.match(rig.query<{ value: string }>("select value from core_settings where module = 'roblox'")[0]!.value, /"group":500/);
    // The same group in /settings: a rank card says so and /settings keeps the problem.
    rig.secrets.add("ROBLOX_API_KEY");
    setRoblox(rig, { group: 999_999 });
    const rank = await rig.command("roblox rank", { member: IDS.bo }, { user: ada });
    assert.match(answer(rank), /Roblox has no group 999999 any more/);
    assert.deepEqual(problems(rig).map(row => row.purpose), ["roblox-group"]);
  } finally { rig.close(); }
});

test("the ranking key: missing says so and refuses ranks, saved is shown, and a bad Key name is no key (spec 28)", { skip, timeout: 120_000 }, async () => {
  const { rig } = await robloxBot();
  try {
    setup(rig);
    rig.exec("insert into roblox_servers (guild_id, setup_at) values (?, ?) on conflict (guild_id) do update set setup_at = excluded.setup_at", IDS.guildA, Date.now());
    ok(await press(rig, bo));
    const noKey = await rig.command("roblox rank", { member: IDS.bo }, { user: ada });
    assert.match(answer(noKey), /Ranking from Discord isn't set up yet/);
    const card = await rig.command("roblox setup");
    assert.match(answer(card), /⬜ \*\*Ranking from Discord\*\* Needs a key/);
    const cardId = rig.lastMessageId(card);
    const page = await rig.click(`roblox:setup:ranking:${IDS.ada}`, { messageId: cardId });
    assert.match(answer(page), /⬜ No key yet\./);
    // The secret saved on the bot's page: the same page says so, and ranks from applications can be on.
    rig.secrets.add("ROBLOX_API_KEY");
    const saved = await rig.click(`roblox:setup:ranking:${IDS.ada}`, { messageId: cardId });
    assert.match(answer(saved), /✅ A key is saved as ROBLOX_API_KEY\./);
    assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "ranks" }))), false);
    setRoblox(rig, { rankFromApplications: true });
    assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "ranks" }))), true);
    // A Key name that isn't a secret's name is no key, even with the secret there.
    setRoblox(rig, { keyName: "not a name" });
    assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "ranks" }))), false);
    assert.match(answer(await rig.command("roblox rank", { member: IDS.bo }, { user: ada })), /isn't set up yet/);
  } finally { rig.close(); }
});

test("storage: the module's own tables, one row per member per server, and a relink replaces it", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    const tables = rig.query<{ name: string }>("select name from sqlite_master where type = 'table' and name like 'roblox%' order by name").map(row => row.name);
    assert.deepEqual(tables, ["roblox_binds", "roblox_cards", "roblox_counters", "roblox_pending", "roblox_people", "roblox_ranks", "roblox_servers"]);
    ok(await press(rig, bo));
    roblox.account(21, "bo2_rbx", { days: 400 }).join(21, GROUP, 50).link(IDS.bo, 21);
    ok(await press(rig, bo));
    const rows = rig.query<{ guild_id: string; roblox_id: number }>("select guild_id, roblox_id from roblox_people where user_id = ?", IDS.bo);
    assert.deepEqual(rows, [{ guild_id: IDS.guildA, roblox_id: 21 }], "a second link replaces the row, it doesn't add one");
    // Another server keeps its own row about the same person.
    await rig.command("help", {}, { guild: IDS.guildB });
    setup(rig, {}, IDS.guildB);
    ok(await rig.command("roblox verify", {}, { user: bo, guild: IDS.guildB }));
    assert.deepEqual([IDS.guildA, IDS.guildB].flatMap(guild => rig.queryIn<{ guild_id: string }>(guild, "select guild_id from roblox_people where user_id = ?", IDS.bo).map(row => row.guild_id)), [IDS.guildA, IDS.guildB]);
    assert.equal(person(rig, IDS.bo, IDS.guildB)!.roblox_id, 21);
    assert.equal(server(rig, IDS.guildB)!.group_name, "Ace Military");
  } finally { rig.close(); }
});

test("a bot with no key and no group says what the spec says, gives no roles, and never reaches the network itself", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    const run = await rig.command("roblox verify", {}, { user: bo });
    const said = answer(run);
    assert.match(said, /Your Roblox account/);
    assert.match(said, /bo\\?_rbx/);
    assert.match(said, /Staff haven't set up roles here yet/);
    assert.deepEqual(held(rig, IDS.bo), []);
    assert.equal(person(rig, IDS.bo), undefined, "nothing was kept about them");
    assert.deepEqual(roblox.asked("groups"), [], "not set up: a press reads their link, and no rank");
    const rank = await rig.command("roblox rank", { member: IDS.bo }, { user: ada });
    assert.match(answer(rank), /Ranking from Discord isn't set up yet/);
    assert.deepEqual(roblox.asked("setRank"), []);
    assert.deepEqual(rig.fetches, [], "ctx.fetch is never used: roblox is camel's (ctx.roblox), never the bot's own calls");
  } finally { rig.close(); }
});

test("the seam other modules read: account, namesOf, discordOf, boundRoles and group (spec 47)", { skip, timeout: 120_000 }, async () => {
  const { rig } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    const read = async (what: string, who: string = IDS.bo) => JSON.parse(answer(await rig.command("probe read", { what, who })));
    assert.deepEqual(await read("account"), { id: 20, name: "bo_rbx", displayName: "Bo Rbx", via: "oauth", inGroup: true, rank: 50, rankName: "Sergeant", checkedAt: person(rig, IDS.bo)!.checked_at });
    assert.equal(await read("account", IDS.cy), null);
    assert.deepEqual(await read("names", `${IDS.bo},${IDS.cy}`), { [IDS.bo]: "bo_rbx" });
    assert.equal(await read("discord", "20"), IDS.bo);
    assert.equal(await read("discord", "99"), null);
    assert.deepEqual((await read("bound") as string[]).sort(), [ROLE.linked, ROLE.sergeant].sort());
    assert.deepEqual(await read("group"), { id: GROUP, name: "Ace Military", url: "https://www.roblox.com/communities/500" });
  } finally { rig.close(); }
});

test("the bus: roblox:set-rank changes the rank, logs it and moves their Discord roles, and without a key it changes nothing (spec 29, 45)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 60, max_rank: 60, role_id: ROLE.staffSergeant });
    ok(await press(rig, bo));
    rig.secrets.add("ROBLOX_API_KEY");
    const setRun = await rig.command("probe bus", { what: "rank", who: IDS.bo, rank: "60" }, { user: ada });
    const [answerOfBus] = JSON.parse(answer(setRun));
    assert.equal(answerOfBus.ok, true);
    assert.deepEqual(answerOfBus.from, { rank: 50, name: "Sergeant" });
    assert.deepEqual(answerOfBus.to, { rank: 60, name: "Staff Sergeant" });
    assert.equal(roblox.changes.length, 1);
    assert.deepEqual([roblox.changes[0]!.group, roblox.changes[0]!.user, roblox.changes[0]!.role], [GROUP, 20, 60]);
    assert.equal(roblox.changes[0]!.options.secret, "ROBLOX_API_KEY", "the rank change names the secret; only the host reads what is in it");
    assert.equal(roblox.changes[0]!.options.reason, `${IDS.ada}: a probe`);
    assert.match(sent(setRun, RANKS), /📈 \*\*Promoted\*\* bo\\?_rbx \(<@300000000000000002>\) from \*\*Sergeant\*\* to \*\*Staff Sergeant\*\* in Ace Military\. By <@300000000000000001>\. “a probe”/);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.staffSergeant]);
    const [rank] = rig.query<Record<string, string | number>>("select * from roblox_ranks where guild_id = ? order by n desc limit 1", IDS.guildA);
    assert.deepEqual([rank!.from_rank, rank!.to_rank, rank!.by, rank!.reason], [50, 60, IDS.ada, "a probe"]);
    // roblox:sync answers what a check came to, in words for staff.
    const [synced] = JSON.parse(answer(await rig.command("probe bus", { what: "sync", who: IDS.bo })));
    assert.match(synced.text, /Nothing needed changing for <@300000000000000002>/);
    // No key: the answer says so, and nothing is asked of Roblox.
    rig.secrets.clear();
    const changes = roblox.changes.length;
    const [none] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: IDS.bo, rank: "50" }, { user: ada })));
    assert.equal(none.ok, false);
    assert.match(none.text, /isn't set up yet/);
    assert.equal(roblox.changes.length, changes);
  } finally { rig.close(); }
});

test("with verification in the bot its Verified role opens the server: no Roblox roles before it, and the Role for linked members isn't used (spec 38, 39)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot({ verification: true });
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    const gated = await press(rig, bo);
    assert.match(answer(gated), /Press \*\*Verify\*\* on the server's verify panel/);
    assert.deepEqual(held(rig, IDS.bo), []);
    // Verification gave its role: the next check gives theirs, and never the Role for linked members.
    rig.roles.set(IDS.bo, new Set([VERIFIED]));
    ok(await press(rig, bo));
    assert.deepEqual(held(rig, IDS.bo), [ROLE.sergeant, VERIFIED]);
    // verification:verified checks them as the event's person, with their roles read fresh.
    roblox.account(30, "cy_rbx", { days: 400 }).join(30, GROUP, 50).link(IDS.cy, 30);
    rig.roles.set(IDS.cy, new Set([VERIFIED]));
    ok(await rig.command("probe bus", { what: "verified", who: IDS.cy }));
    assert.deepEqual(held(rig, IDS.cy), [ROLE.sergeant, VERIFIED]);
  } finally { rig.close(); }
});

/** verification's role in a test server: the preview's "Member", a role listRoles knows and a name match can find. */
const MEMBER_ROLE = "100000000000000012";

test("setup asks staff to confirm same-name roles, so the owner's Admin role is never bound or taken (blocker 1)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    // A new group's ranks: Member (1) and Admin (254), matching the server's own Member and Moderator roles.
    roblox.addGroup(GROUP, "Ace Military", [[0, "Guest"], [1, "Member"], [254, "Moderator"], [255, "Owner"]]).join(10, GROUP, 255);
    setup(rig);
    // The owner holds "Admin" (the preview's Moderator: Kick and Ban): a name match must not hand it to rank 254.
    rig.roles.set(IDS.ada, new Set(["100000000000000011"]));
    const run = await rig.click(`roblox:setup:military:${IDS.ada}`);
    const said = answer(run);
    assert.match(said, /These look like the same rank/);
    assert.match(said, /Kick Members/);
    assert.match(said, /Ban Members/);
    assert.deepEqual(rig.query<{ role_id: string }>("select role_id from roblox_binds where guild_id = ? and role_id = ?", IDS.guildA, "100000000000000011"), [], "a role that grants powers isn't bound by its name");
    assert.ok(held(rig, IDS.ada).includes("100000000000000011"), "the owner keeps their Admin role through setup");
    // What staff confirm is bound: the Member (1) match, once they say so.
    ok(await rig.click(`roblox:setup:use:${IDS.ada}`, { messageId: rig.lastMessageId(run) }));
    const binds = rig.query<{ role_id: string }>("select role_id from roblox_binds where guild_id = ? and kind = 'rank'", IDS.guildA).map(row => row.role_id);
    assert.deepEqual(binds, [MEMBER_ROLE]);
  } finally { rig.close(); }
});

test("a Member (1) matching verification's role is refused, not bound (blocker 1)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot({ verification: true, verifiedRole: MEMBER_ROLE });
  try {
    roblox.addGroup(GROUP, "Ace Military", [[0, "Guest"], [1, "Member"], [255, "Owner"]]).join(10, GROUP, 255);
    setup(rig);
    const run = await rig.click(`roblox:setup:roleplay:${IDS.ada}`);
    assert.match(answer(run), /is verification's role/);
    assert.deepEqual(rig.query<{ role_id: string }>("select role_id from roblox_binds where guild_id = ? and kind = 'rank'", IDS.guildA), []);
    // The rest of the preset still ran: the Group Member role is made and bound.
    const kinds = rig.query<{ kind: string }>("select kind from roblox_binds where guild_id = ?", IDS.guildA).map(row => row.kind);
    assert.deepEqual(kinds, ["group"]);
  } finally { rig.close(); }
});

test("whois acts on the member asked about, and discordOf skips a held holder, when two members share an account (should-fix 2)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    // Cy first linked another account, long ago: linked_at keeps that first sight through a relink.
    roblox.account(31, "cy_old", { days: 900 }).join(31, GROUP, 50).link(IDS.cy, 31);
    ok(await press(rig, cy));
    rig.exec("update roblox_people set linked_at = ? where guild_id = ? and user_id = ?", Date.now() - 3 * DAY, IDS.guildA, IDS.cy);
    // Bo links X (his account, 20); then Cy relinks to X, and the one-account rule holds him.
    ok(await press(rig, bo));
    roblox.link(IDS.cy, 20);
    ok(await press(rig, cy));
    assert.equal(person(rig, IDS.cy)!.flag, "shared");
    assert.deepEqual(held(rig, IDS.cy), [], "a held new account loses the old account's roles");
    // whois @Cy: Bo's is the account's first row, but the buttons are Cy's.
    const looked = await rig.command("roblox whois", { member: IDS.cy }, { user: ada });
    const shown = JSON.stringify(lastMessage(looked));
    assert.match(answer(looked), /Linked to <@300000000000000002>/);
    assert.match(shown, new RegExp(`roblox:who:u:${IDS.cy}`));
    assert.match(shown, new RegExp(`roblox:who:l:${IDS.cy}`));
    assert.doesNotMatch(shown, new RegExp(`roblox:who:[ul]:${IDS.bo}`));
    // The account's member here is the one a requirement doesn't hold.
    assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "discord", who: "20" }))), IDS.bo);
    // Letting Cy in acts on Cy and gives him the roles of the account they now share.
    const letIn = await rig.click(`roblox:who:l:${IDS.cy}`, { user: ada });
    assert.match(answer(letIn), /Let <@300000000000000003> in/);
    assert.deepEqual(held(rig, IDS.cy), [ROLE.linked, ROLE.sergeant]);
    // With the one-account rule off neither row is flagged: the holder who linked the account first is its person, not
    // the member first seen here (Cy's linked_at is three days older).
    rig.exec("update roblox_people set flag = null where guild_id = ? and user_id = ?", IDS.guildA, IDS.cy);
    assert.equal(JSON.parse(answer(await rig.command("probe read", { what: "discord", who: "20" }))), IDS.bo);
  } finally { rig.close(); }
});

test("check() keeps nothing, so the check after verification:verified logs the link and emits roblox:linked (should-fix 3)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig, { minAge: 30 * DAY });
    roblox.account(30, "cy_rbx", { days: 12 }).join(30, GROUP, 50).link(IDS.cy, 30);
    // Verification's read: too young, and the module writes nothing about it.
    const gate = await check(rig, IDS.cy);
    assert.deepEqual([gate.ok, gate.why], [false, "young"]);
    assert.equal(person(rig, IDS.cy), undefined, "check() is read only");
    // Verified: the check that follows sees the new link, logs both lines and tells the bus.
    const run = await rig.command("probe bus", { what: "verified", who: IDS.cy }, { user: cy });
    assert.match(sent(run, LOG), /linked Roblox \*\*cy\\?_rbx\*\*/);
    assert.match(sent(run, LOG), /12 days old/, "the held log line isn't skipped");
    assert.deepEqual(JSON.parse(answer(await rig.command("probe read", { what: "links" }))), [{ user_id: IDS.cy, roblox_id: 30, first: 1 }]);
    assert.equal(person(rig, IDS.cy)!.flag, "young");
  } finally { rig.close(); }
});

test("losing verification's Verified role takes the rank roles too (should-fix 4)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot({ verification: true });
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    roblox.account(30, "cy_rbx", { days: 400 }).join(30, GROUP, 50).link(IDS.cy, 30);
    rig.roles.set(IDS.cy, new Set([VERIFIED]));
    ok(await press(rig, cy));
    assert.deepEqual(held(rig, IDS.cy), [ROLE.sergeant, VERIFIED]);
    // Verification takes its role back: the next check takes every role this module manages.
    rig.roles.set(IDS.cy, new Set());
    const run = await press(rig, cy);
    assert.match(answer(run), /Press \*\*Verify\*\* on the server's verify panel/);
    assert.deepEqual(held(rig, IDS.cy), []);
    assert.equal(person(rig, IDS.cy)!.flag, null);
  } finally { rig.close(); }
});

test("an accepted application ranks the account they have now, not this server's stale row (should-fix 5)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 10, max_rank: 10, role_id: ROLE.private });
    setRoblox(rig, { rankFromApplications: true });
    rig.secrets.add("ROBLOX_API_KEY");
    ok(await press(rig, bo));
    assert.equal(person(rig, IDS.bo)!.roblox_id, 20);
    // Bo relinks to 21 and nobody has checked him yet: the row still says 20.
    roblox.account(21, "bo2_rbx", { days: 900 }).join(21, GROUP, 1).link(IDS.bo, 21);
    ok(await rig.command("probe bus", { what: "accepted", who: IDS.bo, role: ROLE.private }, { user: ada }));
    assert.deepEqual(roblox.changes.map(change => [change.user, change.role]), [[21, 10]], "the account they have now is the one ranked");
    assert.equal(roblox.rankOf(20, GROUP), 50, "the old account is untouched");
    const [row] = rig.query<{ roblox_id: number }>("select roblox_id from roblox_ranks where guild_id = ? order by n desc limit 1", IDS.guildA);
    assert.equal(row!.roblox_id, 21);
  } finally { rig.close(); }
});

test("a check Roblox is busy in the middle of keeps the roles they have (should-fix 4)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    ok(await press(rig, bo));
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    const real = roblox.groups.bind(roblox);
    roblox.groups = async () => { throw new Error("Roblox's rate limit for groups is used up: try again in 30 s"); };
    const run = await press(rig, bo);
    assert.match(answer(run), /Roblox is busy right now/);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant], "a check it can't finish takes nothing");
    roblox.groups = real;
  } finally { rig.close(); }
});

test("a module can't set an officer rank on the bus, and a held row isn't ranked at all (should-fix 5)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    rig.secrets.add("ROBLOX_API_KEY");
    ok(await press(rig, bo));
    const [above] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: IDS.bo, rank: "200" }, { user: ada })));
    assert.equal(above.ok, false);
    assert.match(above.text, /above the 100/);
    assert.equal(roblox.changes.length, 0);
    // Held by a requirement: even a rank under the cap waits for staff's Let in anyway.
    rig.exec("update roblox_people set flag = 'young' where guild_id = ? and user_id = ?", IDS.guildA, IDS.bo);
    const [heldRow] = JSON.parse(answer(await rig.command("probe bus", { what: "rank", who: IDS.bo, rank: "60" }, { user: ada })));
    assert.equal(heldRow.ok, false);
    assert.match(heldRow.text, /requirement/);
    assert.equal(roblox.changes.length, 0);
  } finally { rig.close(); }
});

test("the sweep queues no checks for a server the bot was removed from", { skip, timeout: 120_000 }, async () => {
  const { rig } = await robloxBot();
  try {
    setup(rig);
    await rig.command("help", {}, { guild: IDS.guildB });
    setup(rig, {}, IDS.guildB);
    ok(await press(rig, bo));
    ok(await rig.command("roblox verify", {}, { user: bo, guild: IDS.guildB }));
    for (const guild of [IDS.guildA, IDS.guildB]) rig.execIn(guild, "update roblox_people set checked_at = ?", Date.now() - 2 * DAY);
    rig.refusals.set(`getServer:${IDS.guildB}`, "camelBot isn't in this server anymore");
    for (const guild of [IDS.guildA, IDS.guildB]) ok(await rig.schedule("core:server-sweep", guild));
    const jobs = rig.query<{ guild: string }>("select guild from core_queue where module = 'roblox'").map(row => row.guild);
    assert.ok(jobs.includes(IDS.guildA), "the server it is in is still checked");
    assert.ok(!jobs.includes(IDS.guildB), "nothing is queued for the server it left");
  } finally { rig.close(); }
});

test("setup, link, rank sync, and read-only /roblox status diagnostic (before and after sync)", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    // 1. Unlinked admin runs /roblox setup: gets Link Roblox + I've linked, then links and refreshes.
    roblox.unlink(IDS.ada);
    const step1Unlinked = await rig.command("roblox setup", {}, { user: ada });
    assert.match(answer(step1Unlinked), /Link your Roblox account to pick from your groups/);
    assert.match(JSON.stringify(lastMessage(step1Unlinked)), /roblox:setup:group:/);
    const cardId = rig.lastMessageId(step1Unlinked);
    roblox.link(IDS.ada, 10);
    const step1Linked = await rig.click(`roblox:setup:group:${IDS.ada}`, { user: ada, messageId: cardId });
    assert.match(answer(step1Linked), /Ace Military/);

    // 2. Pick group 500: before any sync runs, /roblox status reports "never run" and makes zero writes.
    const step2 = await rig.click(`roblox:setup:gsel:${IDS.ada}`, { user: ada, values: [String(GROUP)], messageId: cardId });
    assert.match(answer(step2), /What is this server for\?/);

    const beforeStatus = await rig.command("roblox status", { member: IDS.cy }, { user: ada });
    const beforeText = answer(beforeStatus);
    assert.match(beforeText, /Ace Military/);
    assert.match(beforeText, /\*\*Last successful sync\*\* never run/i);
    assert.match(beforeText, /no Roblox account linked yet/i);
    assert.match(beforeText, /Rank changes \(optional\)/i);
    assert.match(beforeText, /No Open Cloud key saved/i);
    assert.equal(roblox.changes.length, 0);
    assert.deepEqual(held(rig, IDS.bo), []);

    // 3. Apply the military preset, bind Sergeant (50) -> ROLE.sergeant, then member links & verifies.
    ok(await rig.click(`roblox:setup:military:${IDS.ada}`, { user: ada, messageId: cardId }));
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    setRoblox(rig, { linkedRole: ROLE.linked, logChannel: LOG });

    const verifyBo = await rig.command("roblox verify", {}, { user: bo });
    assert.match(answer(verifyBo), /You're verified/);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);

    const afterStatus = await rig.command("roblox status", { member: IDS.bo }, { user: ada });
    const afterText = answer(afterStatus);
    assert.match(afterText, /\*\*Last successful sync\*\* <t:\d+:R>/);
    assert.match(afterText, /bo\\?_rbx/);
    assert.match(afterText, /\*\*Sergeant\*\* \(50\)/);
    assert.match(JSON.stringify(lastMessage(afterStatus)), /https:\/\/www\.roblox\.com\/users\/20\/profile/);
    assert.equal(roblox.changes.length, 0, "status diagnostic never performs rank writes");
  } finally { rig.close(); }
});

test("read-only /roblox status distinguishes missing Manage Roles permission, role hierarchy, deleted roles, and Roblox outage", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    // Add a deleted Discord role binding and a stale Roblox rank binding.
    bind(rig, { min_rank: 77, max_rank: 77, role_id: "400000000000000099" });

    // 1. Deleted role + stale rank detected in read-only diagnostic.
    const badBindings = await rig.command("roblox status", {}, { user: ada });
    const badText = answer(badBindings);
    assert.match(badText, /Invalid role mapping.*no longer exist in this server/i);
    assert.match(badText, /Invalid rank mapping.*77.*no longer exists/i);
    assert.match(badText, /Next step:/i);

    // 2. Missing Discord Manage Roles permission (refused on addRole during sync).
    rig.execIn(IDS.guildA, "delete from roblox_binds where role_id = ?", "400000000000000099");
    rig.refusals.set("addRole", "Missing Permissions (Manage Roles)");
    const permFail = await rig.command("roblox verify", {}, { user: bo });
    assert.match(answer(permFail), /Staff have been told/i);
    const permStatus = await rig.command("roblox status", { member: IDS.bo }, { user: ada });
    assert.match(answer(permStatus), /Missing Manage Roles permission/i);
    assert.match(answer(permStatus), /\*\*Last successful sync\*\* never run/i);
    rig.refusals.delete("addRole");

    // 3. Role hierarchy issue: bot role sits below a real server role (ADA_ROLE = Moderator).
    rig.execIn(IDS.guildA, "delete from core_problems where module = 'roblox'");
    bind(rig, { min_rank: 60, max_rank: 60, role_id: ADA_ROLE });
    rig.botRole = { id: "100000000000000001", name: "camelBot", position: 1 };
    const hierStatus = await rig.command("roblox status", { member: IDS.bo }, { user: ada });
    assert.match(answer(hierStatus), /Role hierarchy.*sit at or above/i);
    rig.botRole = undefined;

    // 4. Temporary Roblox outage on status check & setup card reports busy cleanly (never "None" or crash).
    const origGroup = roblox.group.bind(roblox);
    roblox.group = async () => { throw new Error("Roblox's rate limit for a group's roles is used up: try again in 45 s"); };
    const busyStatus = await rig.command("roblox status", {}, { user: ada });
    assert.match(answer(busyStatus), /temporarily rate-limited or unreachable/i);
    assert.match(answer(busyStatus), /Wait a minute/i);
    const busySetup = await rig.command("roblox setup", {}, { user: ada });
    assert.match(answer(busySetup), /temporarily rate-limited or unreachable/i);
    roblox.group = origGroup;
  } finally { rig.close(); }
});

test("transient Roblox outage leaves existing roles unchanged, then healthy retry updates roles", { skip, timeout: 120_000 }, async () => {
  const { rig, roblox } = await robloxBot();
  try {
    setup(rig);
    bind(rig, { min_rank: 50, max_rank: 50, role_id: ROLE.sergeant });
    bind(rig, { min_rank: 60, max_rank: 60, role_id: ROLE.staffSergeant });

    // Initial healthy sync: Bo gets Verified + Sergeant (rank 50).
    ok(await press(rig, bo));
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);

    // Roblox experiences a transient 503 / unexpected response outage during sync.
    const origGroups = roblox.groups.bind(roblox);
    roblox.groups = async () => { throw new Error("Roblox returned an unexpected response for a user's groups; try again in a minute"); };
    const duringOutage = await rig.command("roblox update", { member: IDS.bo }, { user: ada });
    assert.match(answer(duringOutage), /Roblox is busy right now/i);
    // Crucial: roles are NOT stripped on transient outage!
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.sergeant]);
    assert.equal(person(rig, IDS.bo)!.main_rank, 50);

    // Outage clears and Bo was promoted to Staff Sergeant (60) on Roblox: healthy retry updates cleanly.
    roblox.groups = origGroups;
    roblox.join(20, GROUP, 60);
    const afterRecovery = ok(await rig.command("roblox update", { member: IDS.bo }, { user: ada }));
    assert.match(answer(afterRecovery), /Updated/i);
    assert.deepEqual(held(rig, IDS.bo), [ROLE.linked, ROLE.staffSergeant]);
    assert.equal(person(rig, IDS.bo)!.main_rank, 60);
  } finally { rig.close(); }
});
