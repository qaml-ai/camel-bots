// Each dashboard method against its Discord card, then every reachable refusal and its unchanged state.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { RobloxGame } from "../src/app/roblox.ts";
import { IDS, type PagePerson, type Run, type TemplateRig } from "./template-harness.ts";
import { ERLC_PLACE, GAME_SAVE_MS, PAGE, TEXT } from "../templates/lib/roblox/config.ts";
import { ada, DAY, GROUP, held, HOUR, LOG, ok, pool, RANKS, robloxBot, ROLE, sent, server, setRoblox, skip, type FakeRoblox } from "./templates-roblox-rig.ts";
import { formatDuration } from "../templates/lib/core/index.ts";
import { validKeyName } from "../templates/lib/roblox/reads.ts";
import { NON_FETCH_SECRETS } from "../src/shared/secret-hosts.ts";
import { GAME_LINK, GAME_CHANNEL, installPageDiscord, MODERATOR, seedRobloxServer, type RobloxSeed } from "./templates-roblox-page-seed.ts";

const options = { skip, timeout: 300_000 };
/** Ids of a channel and a role of another server: this one's lists (the rig's, and the seed's) hold neither. */
const OTHER_CHANNEL = "200000000000000077", OTHER_ROLE = "400000000000000077";
const restoreDiscord = installPageDiscord();
test.after(async () => { restoreDiscord(); await pool.close(); });
type Args = Record<string, unknown>;
type World = { rig: TemplateRig; roblox: FakeRoblox; seed: RobloxSeed };
const observedWords = new Set<string>();
const method = (w: World, name: string, args: Args = {}, who: PagePerson = "owner") => w.rig.pageAs(who, "method", `roblox_${name}`, args);
async function start(verification = false): Promise<World> {
  const w = await robloxBot({ verification });
  try { return { ...w, seed: await seedRobloxServer(w.rig, w.roblox) }; } catch (e) { w.rig.close(); throw e; }
}
function done(run: Run, words: string): void {
  ok(run); assert.deepEqual(run.outcome.result, { done: words }); observedWords.add(words);
}
function stable(value: unknown): unknown {
  if (typeof value === "number") return value > 1e12 ? "<time>" : value;
  if (typeof value === "string") {
    if (/^[{[]/.test(value)) { try { return stable(JSON.parse(value)); } catch { /* ordinary text */ } }
    return value.replace(/<t:\d+(?::\w)?>/g, "<time>");
  }
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stable(v)]));
  return value;
}
const memberships = (roblox: FakeRoblox) => [...roblox.memberships].sort(([a], [b]) => a - b).map(([id, groups]) => [id, [...groups].sort(([a], [b]) => a - b)]);
function rows(rig: TemplateRig) {
  return {
    people: rig.query("select * from roblox_people order by guild_id, user_id"),
    ranks: rig.query("select * from roblox_ranks order by guild_id, n"),
    servers: rig.query("select * from roblox_servers order by guild_id"),
    settings: rig.query("select * from core_settings order by guild, module"),
    queue: rig.query("select module, guild, kind, lane, data from core_queue order by id"),
    counters: rig.query("select * from roblox_counters order by guild_id, name"),
    problems: rig.query("select * from core_problems order by guild, module, purpose"),
  };
}
function effects(w: World, runs: Run[]) {
  const saved = rows(w.rig);
  return stable({
    people: saved.people,
    ranks: saved.ranks.map(({ n: _n, at: _at, ...r }) => r),
    servers: saved.servers.map(r => ({ ...r, game_message: r.game_message ? "<game post>" : "" })),
    settings: saved.settings, queue: saved.queue,
    roles: w.seed.people.map(p => [p.id, held(w.rig, p.id)]),
    changes: w.roblox.changes, memberships: memberships(w.roblox),
    logs: runs.flatMap(run => [sent(run, LOG), sent(run, RANKS)]).filter(Boolean),
  });
}
async function twins(prepare: (w: World) => void | Promise<void>, card: (w: World) => Promise<Run | Run[]>, page: (w: World) => Promise<Run>) {
  const side = async (act: typeof card) => {
    const w = await start();
    try {
      await prepare(w);
      const result = await act(w), runs = Array.isArray(result) ? result : [result];
      runs.forEach(ok);
      return effects(w, runs);
    } finally { w.rig.close(); }
  };
  const expected = await side(card), actual = await side(page);
  assert.deepEqual(actual, expected, "the card and page leave the same rows, roles, Roblox memberships and log lines");
}

for (const which of ["plain", "young", "unlinked"] as const) test(`Update roles matches whois for ${which}`, options, async () => {
  await twins(w => { if (which === "plain") w.roblox.join(w.seed.plain.roblox, GROUP, 60); },
    w => w.rig.click(`roblox:who:u:${w.seed[which].id}`, { user: ada }), async w => {
      const p = w.seed[which], run = await method(w, "update", { member: p.id });
      const words = which === "plain" ? PAGE.updated(p.name, `${PAGE.theyGot("Staff Sergeant")} ${PAGE.wasTaken("Sergeant", false)}`)
        : which === "young" ? PAGE.updatedHeld(p.name, PAGE.staffWhy.young(Math.floor((Date.now() - p.madeAt) / DAY), 30))
        : PAGE.updated(p.name, PAGE.wasTaken("Linked and Staff Sergeant", true));
      done(run, words); return run;
    });
});

test("Let in anyway matches whois, including staff attribution, roles and the log", options, async () => {
  await twins(() => {}, w => w.rig.click(`roblox:who:l:${w.seed.young.id}`, { user: ada }), async w => {
    const run = await method(w, "let_in", { member: w.seed.young.id }); done(run, PAGE.letInDone(w.seed.young.name)); return run;
  });
});

test("Change rank matches the rank card's select, including its reason and Discord role update", options, async () => {
  await twins(w => { w.rig.secrets.add("ROBLOX_API_KEY"); }, async w => {
    const opened = ok(await w.rig.command("roblox rank", { member: w.seed.plain.id, reason: "Passed the leadership course" }));
    const [card] = w.rig.query<{ id: number }>("select id from roblox_cards order by id desc limit 1");
    return w.rig.click(`roblox:rk:${card!.id}:s`, { user: ada, values: ["60"], messageId: w.rig.lastMessageId(opened) });
  }, async w => {
    const run = await method(w, "rank", { member: w.seed.plain.id, rank: 60, reason: "Passed the leadership course" });
    done(run, PAGE.rankDone(w.seed.plain.name, "Staff Sergeant", true)); return run;
  });
});

test("Update everyone matches the command's confirmation and queues the same linked members", options, async () => {
  await twins(() => {}, async w => {
    const opened = ok(await w.rig.command("roblox update"));
    return w.rig.click(`roblox:all:${IDS.ada}`, { user: ada, messageId: w.rig.lastMessageId(opened) });
  }, async w => {
    const run = await method(w, "update_everyone"); done(run, PAGE.everyoneStarted(30, false));
    assert.equal(w.rig.query("select * from core_queue where module = 'roblox' and kind = 'check'").length, 30); return run;
  });
});

const GAME: RobloxGame = {
  id: 6789, rootPlaceId: 9876, name: "Ace Military: Training Grounds", description: "Training and patrols", creator: { id: GROUP, name: "Ace Military", type: "Group" },
  playing: 1204, visits: 2318442, maxPlayers: 50, favorites: 18442, created: "2024-01-01T00:00:00Z", updated: "2026-11-01T00:00:00Z",
};
/** FakeRoblox's base game returns null; this test instance answers as the RobloxHost interface permits. */
function gameFound(roblox: FakeRoblox): void {
  Object.defineProperty(roblox, "game", { configurable: true, value: async () => { roblox.calls.push("game"); return GAME; } });
}
type SettingClick = { key: string; action: "flip" | "set" | "ask"; values?: string[]; typed?: string };
const SAVES: Array<{ action: string; fields: Args; clicks: SettingClick[] }> = [
  { action: "linked", fields: { roblox_linkedRole: ROLE.recruit }, clicks: [{ key: "linkedRole", action: "set", values: [ROLE.recruit] }] },
  { action: "roles", fields: { roblox_minAge: 45 * DAY, roblox_mustBeInGroup: false, roblox_oneAccount: false }, clicks: [
    { key: "minAge", action: "ask", typed: "45d" }, { key: "mustBeInGroup", action: "flip" }, { key: "oneAccount", action: "flip" }] },
  { action: "checks", fields: { roblox_checkEvery: DAY, roblox_takeRoles: false, roblox_onUnlink: "take" }, clicks: [
    { key: "checkEvery", action: "ask", typed: "1d" }, { key: "takeRoles", action: "flip" }, { key: "onUnlink", action: "set", values: ["take"] }] },
  { action: "logs", fields: { roblox_logChannel: IDS.general, roblox_rankLog: IDS.spam, roblox_showRobloxChanges: false }, clicks: [
    { key: "logChannel", action: "set", values: [IDS.general] }, { key: "rankLog", action: "set", values: [IDS.spam] }, { key: "showRobloxChanges", action: "flip" }] },
  { action: "ranking", fields: { roblox_rankRoles: [ROLE.sergeant], roblox_rankFromApplications: true }, clicks: [
    { key: "rankRoles", action: "set", values: [ROLE.sergeant] }, { key: "rankFromApplications", action: "flip" }] },
  { action: "game", fields: { roblox_game: "6789", roblox_gameChannel: GAME_CHANNEL }, clicks: [{ key: "game", action: "ask", typed: "6789" }] },
  { action: "game channel", fields: { roblox_game: GAME_LINK, roblox_gameChannel: IDS.general }, clicks: [{ key: "gameChannel", action: "set", values: [IDS.general] }] },
];
for (const save of SAVES) test(`Settings ${save.action} matches /settings clicks and settingsChanged`, options, async () => {
  await twins(w => { gameFound(w.roblox); }, async w => {
    const runs: Run[] = [];
    for (const click of save.clicks) runs.push(ok(await w.rig.click(`core:s:${click.action}:roblox:${click.key}`, {
      user: ada, ...(click.values ? { values: click.values } : {}),
      ...(click.typed ? { modal: click.key === "game" ? "core-text" : "core-value", fields: { value: click.typed } } : {}),
    })));
    return runs;
  }, async w => {
    const run = await method(w, "settings", { action: save.action.startsWith("game") ? "game" : save.action, ...save.fields });
    done(run, PAGE.saved);
    const stored = JSON.parse(w.rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'roblox'", IDS.guildA)[0]!.value);
    for (const [key, value] of Object.entries(save.fields)) assert.deepEqual(stored[key.slice(7)], value);
    if (save.action.startsWith("game")) {
      assert.ok(server(w.rig)!.game_message);
      assert.ok(run.actions.some(a => a.type === "send" && a.channel === save.fields.roblox_gameChannel));
      if (save.action === "game") assert.deepEqual([server(w.rig)!.game_universe, server(w.rig)!.game_name], [GAME.id, GAME.name]);
    }
    return run;
  });
});

test("Post the game status matches setup's Post it again when its old message is gone", options, async () => {
  await twins(w => { gameFound(w.roblox); w.rig.exec("update roblox_servers set game_message = '' where guild_id = ?", IDS.guildA); },
    w => w.rig.click(`roblox:setup:gagain:${IDS.ada}`, { user: ada }), async w => {
      const run = await method(w, "settings", { action: "post_game" }); done(run, PAGE.gamePosted); return run;
    });
});

// The fix of version 25: emptying Game used to keep the old game, and the next channel change posted it again.
test("an emptied Game is forgotten in /settings and on the page: a later channel change posts nothing", options, async () => {
  const forgotten = (w: World, runs: Run[]) => {
    assert.deepEqual([server(w.rig)!.game_universe, server(w.rig)!.game_name, server(w.rig)!.game_message], [0, "", ""]);
    assert.deepEqual(runs.flatMap(run => run.actions.filter(action => action.type === "send" && action.channel === IDS.general)), [], "no status post in the new channel");
    assert.deepEqual(w.rig.query("select key from core_timers where module = 'roblox' and kind = 'game'"), []);
  };
  await twins(w => { gameFound(w.roblox); }, async w => {
    const runs = [ok(await w.rig.click("core:s:ask:roblox:game", { user: ada, modal: "core-text", fields: { value: "" } })),
      ok(await w.rig.click("core:s:set:roblox:gameChannel", { user: ada, values: [IDS.general] }))];
    forgotten(w, runs); return runs;
  }, async w => {
    const run = await method(w, "settings", { action: "game", roblox_gameChannel: IDS.general, sent: ["roblox_game", "roblox_gameChannel"] });
    done(run, PAGE.saved); forgotten(w, [run]);
    assert.equal(((await w.rig.pageAs("owner", "data", "roblox_overview")).outcome.result as { game?: { none_line?: string } }).game?.none_line, PAGE.gameNone);
    return run;
  });
});

interface Refusal {
  name: string; method: string; args: (w: World) => Args; words: string | ((w: World) => string);
  prepare?: (w: World) => void | Promise<void>; who?: PagePerson; verification?: boolean; attemptedRank?: boolean;
}
const member = (w: World) => ({ member: w.seed.plain.id });
const rank = (w: World) => ({ ...member(w), rank: 60 });
const refusals: Refusal[] = [
  ...["update", "let_in", "rank"].flatMap(method => [
    { name: `${method}: unknown id`, method, args: (w: World) => ({ member: w.seed.missing, ...(method === "rank" ? { rank: 60 } : {}) }), words: PAGE.notFound },
    { name: `${method}: a linked account with no saved row`, method, prepare: (w: World) => { w.roblox.link(w.seed.missing, w.seed.plain.roblox); }, args: (w: World) => ({ member: w.seed.missing, ...(method === "rank" ? { rank: 60 } : {}) }), words: PAGE.notFound },
    { name: `${method}: another server's id`, method, prepare: async (w: World) => { await seedRobloxServer(w.rig, w.roblox, { guild: IDS.guildB }); }, args: () => ({ member: "320000000000000002", ...(method === "rank" ? { rank: 60 } : {}) }), words: PAGE.notFound },
  ]),
  { name: "update: cooldown", method: "update", args: member, words: PAGE.cooldown, prepare: w => {
    w.rig.exec("insert into core_cooldowns (guild, module, name, user_id, until) values (?, 'roblox', 'page-update', ?, ?)", IDS.guildA, IDS.ada, Date.now() + 60_000);
  } },
  { name: "update: server owner", method: "update", args: () => ({ member: IDS.ada }), who: "manager", words: "Nobody can update the server's owner." },
  { name: "update: role above the caller", method: "update", args: member, who: "manager", words: "You can only update members whose highest role is below yours.", prepare: w => { w.rig.roles.set(w.seed.plain.id, new Set([MODERATOR])); } },
  { name: "let in: no longer held", method: "let_in", args: member, words: w => PAGE.notHeld(w.seed.plain.name) },
  { name: "let in: already allowed", method: "let_in", args: w => ({ member: w.seed.allowed.id }), words: w => PAGE.alreadyIn(w.seed.allowed.name) },
  { name: "let in: yourself", method: "let_in", args: () => ({ member: IDS.bo }), who: "manager", words: "You can't let in yourself.", prepare: w => { w.rig.exec("update roblox_people set flag = 'young' where user_id = ?", IDS.bo); } },
  { name: "rank: link removed since the page loaded", method: "rank", args: rank, words: w => PAGE.notLinked(w.seed.plain.name), prepare: w => { w.roblox.unlink(w.seed.plain.id); } },
  { name: "rank: Manage Server alone is not staff", method: "rank", args: rank, who: "manager", words: PAGE.refuse.staff },
  { name: "rank: no key", method: "rank", args: rank, words: PAGE.refuse.noKey, prepare: w => { w.rig.secrets.clear(); } },
  { name: "rank: your own account", method: "rank", args: () => ({ member: IDS.ada, rank: 60 }), words: PAGE.refuse.own },
  { name: "rank: below your own", method: "rank", args: rank, who: "manager", words: PAGE.refuse.below("Sergeant", 50), prepare: w => { setRoblox(w.rig, { rankRoles: [MODERATOR] }); } },
  { name: "rank: link your account first", method: "rank", args: rank, words: PAGE.refuse.linkFirst("roblox verify"), prepare: w => { w.roblox.unlink(IDS.ada); } },
  { name: "rank: caller not in the group", method: "rank", args: rank, words: PAGE.refuse.youNotIn("Ace Military"), prepare: w => { w.roblox.join(10, GROUP, 0); } },
  { name: "rank: a real owner is protected by the earlier ceiling check", method: "rank", args: rank, words: PAGE.refuse.below("Owner", 255), prepare: w => { w.roblox.join(w.seed.plain.roblox, GROUP, 255); } },
  // canRank checks the ceiling before owner. A synthetic rank above 255 is needed to reach that later branch.
  { name: "rank: owner refusal branch with a synthetic higher caller", method: "rank", args: rank, words: PAGE.refuse.owner, prepare: w => {
    w.roblox.groupsById.get(GROUP)!.roles.push({ id: 500256, name: "Synthetic ceiling", rank: 256, memberCount: 1 });
    w.roblox.join(10, GROUP, 256).join(w.seed.plain.roblox, GROUP, 255);
  } },
  { name: "rank: target not in the group", method: "rank", args: rank, words: w => PAGE.refuse.theyNotIn(w.seed.plain.name, "Ace Military"), prepare: w => { w.roblox.join(w.seed.plain.roblox, GROUP, 0); } },
  { name: "rank: group gone", method: "rank", args: rank, words: PAGE.refuse.groupGone("roblox setup"), prepare: w => { w.roblox.groupsById.delete(GROUP); } },
  { name: "rank: no group branch with a synthetic group zero", method: "rank", args: rank, words: PAGE.refuse.noGroup("roblox setup"), prepare: w => { setRoblox(w.rig, { group: 0 }); w.roblox.addGroup(0, "No group", [[1, "Recruit"]]); } },
  { name: "rank: missing rank seven", method: "rank", args: w => ({ ...member(w), rank: 7 }), words: PAGE.refuse.noRank(7, "Ace Military"), attemptedRank: true },
  ...[
    ["refused", "Roblox refused this change: 403", PAGE.refuse.refused("Ace Military")],
    ["busy", "Roblox didn't answer", PAGE.busy],
  ].map(([name, error, words]) => ({ name: `rank: ${name}`, method: "rank", args: rank, words: words!, attemptedRank: true, prepare: (w: World) => { w.roblox.setRankFails = error!; } })),
  { name: "rank: busy before a write", method: "rank", args: rank, words: PAGE.busy, prepare: w => { w.roblox.groups = async () => { throw new Error("Roblox didn't answer"); }; } },
  { name: "update: Roblox busy", method: "update", args: member, words: PAGE.busy, prepare: w => { w.roblox.groups = async () => { throw new Error("Roblox didn't answer"); }; } },
  { name: "everyone: already running", method: "update_everyone", args: () => ({}), words: PAGE.running(3, 30), prepare: w => {
    w.rig.exec("update roblox_servers set everyone = ?", JSON.stringify({ by: IDS.ada, at: Date.now(), total: 30, done: 3, changed: 1, left: 0, unlinked: 0, scan: null }));
  } },
  { name: "everyone: setup first", method: "update_everyone", args: () => ({}), words: PAGE.setUpFirst("roblox setup"), prepare: w => { setRoblox(w.rig, { ready: false }); } },
  { name: "everyone: Discord busy", method: "update_everyone", args: () => ({}), words: PAGE.discordBusy, prepare: w => { w.rig.refusals.set("listMembers", "Discord rate limited this request (try it again later)"); } },
  // The window sent what it showed: the hold Let in anyway skips, and the Roblox account Change rank changes.
  { name: "let in: the hold changed since the window opened", method: "let_in", args: w => ({ member: w.seed.young.id, hold: "group" }), words: PAGE.changedSince },
  { name: "let in: their Roblox account changed since the window opened", method: "let_in", args: w => ({ member: w.seed.young.id, hold: "young", roblox: w.seed.young.roblox + 1 }), words: PAGE.changedSince },
  { name: "rank: the account changed since the window opened", method: "rank", args: w => ({ ...rank(w), roblox: w.seed.plain.roblox + 1 }), words: PAGE.changedSince },
  { name: "rank: their link moved to another account since", method: "rank", args: w => ({ ...rank(w), roblox: w.seed.plain.roblox }), words: PAGE.changedSince,
    prepare: w => { w.roblox.account(7777, "NewAccount_1").link(w.seed.plain.id, 7777); } },
  // A Key name must start with ROBLOX_: another of the owner's secrets is never the ranking key.
  { name: "rank: a Key name outside ROBLOX_", method: "rank", args: rank, words: PAGE.refuse.noKey, prepare: w => { setRoblox(w.rig, { keyName: "OPENAI_API_KEY" }); w.rig.secrets.add("OPENAI_API_KEY"); } },
  // Nor the platform's own ROBLOX_GAME_SECRET (the game's webhook secret), though it starts with ROBLOX_.
  { name: "rank: the platform's ROBLOX_GAME_SECRET as the Key name", method: "rank", args: rank, words: PAGE.refuse.noKey, prepare: w => { setRoblox(w.rig, { keyName: "ROBLOX_GAME_SECRET" }); w.rig.secrets.add("ROBLOX_GAME_SECRET"); } },
  // The window sent the rank it showed: Roblox has another now, so an absolute rank could be a demotion.
  { name: "rank: their rank changed on Roblox since the window opened", method: "rank", args: w => ({ ...rank(w), from: w.seed.plain.rank }), words: PAGE.rankChangedSince,
    prepare: w => { w.roblox.join(w.seed.plain.roblox, GROUP, 40); } },
  { name: "settings: linked role is verification's", method: "settings", args: () => ({ action: "linked", roblox_linkedRole: ROLE.linked }), words: PAGE.notUsed, verification: true },
  // core.checkSetting's own sentences (/settings' checks), passed through as they are plain.
  { name: "settings: /settings' own check on a duration", method: "settings", args: () => ({ action: "checks", roblox_checkEvery: 1 }),
    words: `Check ranks every takes a time like 30s, 5m, 2h or 1d (${formatDuration(HOUR)} to ${formatDuration(7 * DAY)}).` },
  { name: "settings: an invalid value after a valid one saves neither", method: "settings", args: () => ({ action: "logs", roblox_logChannel: IDS.general, roblox_rankLog: "bad" }), words: "Rank log channel takes a channel, or none." },
  // core.checkSettingIn: a channel or role this server doesn't have (another server's) is refused in /settings' words, by
  // the method itself, since a hand-made call to it meets no picker check when the bot has no ui/roblox.tsx. With the
  // page, camel's picker check turns them away first (templates-roblox-page.test.ts, "camel's picker check").
  { name: "settings: another server's channel", method: "settings", args: () => ({ action: "logs", roblox_logChannel: OTHER_CHANNEL, roblox_rankLog: RANKS }),
    words: "Log channel takes a channel of this server that the bot can see (text), or none." },
  { name: "settings: another server's role", method: "settings", args: () => ({ action: "linked", roblox_linkedRole: OTHER_ROLE }),
    words: "Role for linked members takes a role of this server, or none." },
  { name: "settings: another server's roles", method: "settings", args: () => ({ action: "ranking", roblox_rankRoles: [ROLE.sergeant, OTHER_ROLE], roblox_rankFromApplications: false }),
    words: "Can change ranks takes up to 25 roles of this server." },
  { name: "settings: another server's game status channel", method: "settings", args: () => ({ action: "game", roblox_game: GAME_LINK, roblox_gameChannel: OTHER_CHANNEL }),
    words: "Game status channel takes a channel of this server that the bot can see (text or announcement), or none." },
  { name: "settings: Discord busy reading the server's channels", method: "settings", args: () => ({ action: "logs", roblox_logChannel: OTHER_CHANNEL }), words: PAGE.discordBusy,
    prepare: w => { w.rig.refusals.set("listChannels", "Discord rate limited this request (try it again later)"); } },
  { name: "post game: no game", method: "settings", args: () => ({ action: "post_game" }), words: PAGE.noGame, prepare: w => { w.rig.exec("update roblox_servers set game_universe = 0"); } },
  { name: "post game: no channel", method: "settings", args: () => ({ action: "post_game" }), words: PAGE.noGameChannel, prepare: w => { setRoblox(w.rig, { gameChannel: null }); } },
  { name: "post game: already up", method: "settings", args: () => ({ action: "post_game" }), words: PAGE.postUp },
  { name: "post game: Discord refuses", method: "settings", args: () => ({ action: "post_game" }), words: PAGE.postFailed, prepare: w => {
    gameFound(w.roblox); w.rig.exec("update roblox_servers set game_message = ''"); w.rig.refusals.set("send", "Missing Permissions");
  } },
  { name: "reload: snowflake-shaped text that is not a member id", method: "update", args: () => ({ member: "x".repeat(18) }), words: PAGE.reload },
];

for (const refusal of refusals) test(`refused without a state change: ${refusal.name}`, options, async () => {
  const w = await start(refusal.verification);
  try {
    w.rig.secrets.add("ROBLOX_API_KEY"); await refusal.prepare?.(w);
    const before = { rows: rows(w.rig), roles: [...w.rig.roles].map(([id, roles]) => [id, [...roles]]), memberships: memberships(w.roblox) };
    const changes = w.roblox.changes.length;
    const run = await method(w, refusal.method, refusal.args(w), refusal.who);
    const words = typeof refusal.words === "function" ? refusal.words(w) : refusal.words;
    assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
    observedWords.add(words);
    assert.deepEqual({ rows: rows(w.rig), roles: [...w.rig.roles].map(([id, roles]) => [id, [...roles]]), memberships: memberships(w.roblox) }, before);
    // FakeRoblox.changes records ATTEMPTS, including throws. A refused write must leave the actual memberships alone.
    assert.equal(w.roblox.changes.length - changes, refusal.attemptedRank ? 1 : 0);
    assert.deepEqual(run.actions, []);
    assert.deepEqual(run.logs.filter(line => /^error:|\b[A-Z][a-z]+Error\b/.test(line)), []);
  } finally { w.rig.close(); }
});

test("bad actions, malformed ids and out-of-range ranks are rejected by the input schema as request errors", options, async () => {
  const w = await start();
  try {
    const before = rows(w.rig), changes = [...w.roblox.changes];
    for (const [name, args] of [["settings", { action: "not-used" }], ["update", { member: "bad" }], ["rank", { ...member(w), rank: 999 }], ["rank", { ...member(w), rank: 0 }]] as const) {
      const run = await method(w, name, args);
      assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql], [false, "request", [], []]);
      assert.deepEqual(rows(w.rig), before); assert.deepEqual(w.roblox.changes, changes);
    }
  } finally { w.rig.close(); }
});

test("the other successful outcomes say what happened: unchanged rank, no role changes, left, unlinked, held and busy let-in", options, async () => {
  const w = await start();
  try {
    w.rig.secrets.add("ROBLOX_API_KEY");
    done(await method(w, "rank", { ...member(w), rank: w.seed.plain.rank }), PAGE.rankSame(w.seed.plain.name, "Sergeant"));
    done(await method(w, "update", member(w)), PAGE.nothingFor(w.seed.plain.name));
    w.rig.exec("delete from core_cooldowns");
    w.rig.inServer.set(`${IDS.guildA}:${w.seed.plain.id}`, null);
    done(await method(w, "update", member(w)), PAGE.left(w.seed.plain.name));
    w.rig.exec("delete from core_cooldowns");
    w.roblox.unlink(w.seed.notIn.id); w.rig.roles.set(w.seed.notIn.id, new Set());
    done(await method(w, "update", { member: w.seed.notIn.id }), PAGE.hasntLinked(w.seed.notIn.name));
    for (const [p, why] of [[w.seed.group, PAGE.staffWhy.group("Ace Military")], [w.seed.shared, PAGE.staffWhy.shared(w.seed.holder.name)]] as const) {
      w.rig.exec("delete from core_cooldowns"); done(await method(w, "update", { member: p.id }), PAGE.updatedHeld(p.name, why));
    }
    w.roblox.groups = async () => { throw new Error("Roblox didn't answer"); };
    done(await method(w, "let_in", { member: w.seed.young.id }), PAGE.letInBusy(w.seed.young.name));
  } finally { w.rig.close(); }
});

test("a member waiting for verification gets the gated done words", options, async () => {
  const w = await start(true);
  try { done(await method(w, "update", member(w)), PAGE.updatedGated(w.seed.plain.name)); } finally { w.rig.close(); }
});

function wordProblems(words: string): string[] {
  const problems: string[] = [];
  if (!words.trim()) problems.push("no words");
  if (/<@|<#|<t:|<\/|\*\*|\b\d{15,}\b/.test(words)) problems.push("Discord formatting or an id");
  if (words.length > 200) problems.push("over 200 characters");
  if (!words.endsWith(".")) problems.push("no final period");
  if (words.split(/(?<=[.!?])\s+/).some(sentence => !/[\p{L}\p{N}]/u.test(sentence))) problems.push("empty sentence");
  return problems;
}
test("every refusal and done sentence is short plain text with a final period", options, () => {
  // Include fixed branches unreachable with the shipped switches, and every done constructor even if a previous test failed.
  const all = [...observedWords, PAGE.reload, PAGE.notFound, PAGE.cooldown, PAGE.busy, ...Object.values(PAGE.refuse).filter(v => typeof v === "string"),
    PAGE.refuse.below("Owner", 255), PAGE.refuse.linkFirst("roblox verify"), PAGE.refuse.noGroup("roblox setup"), PAGE.refuse.groupGone("roblox setup"),
    PAGE.refuse.youNotIn("Ace Military"), PAGE.refuse.theyNotIn("Maple", "Ace Military"), PAGE.refuse.noRank(7, "Ace Military"), PAGE.refuse.refused("Ace Military"),
    PAGE.notHeld("Maple"), PAGE.alreadyIn("Maple"), PAGE.notLinked("Maple"), PAGE.setUpFirst("roblox setup"), PAGE.running(3, 30),
    PAGE.notUsed, PAGE.badSetting("Rank log channel"), PAGE.gameErlc, PAGE.discordBusy, PAGE.rolesNotAllowed, PAGE.changedSince, PAGE.gameUnread,
    PAGE.rankKeyRefused, PAGE.rankPausedDone("25 minutes"), PAGE.rankDoneLater("Maple", "Sergeant"), PAGE.refuse.othersServer, PAGE.rankChangedSince, TEXT.othersServerRank, TEXT.rankNotHere, PAGE.gameNotFound, PAGE.noGame, PAGE.noGameChannel, PAGE.postUp, PAGE.postFailed,
    PAGE.saved, PAGE.updated("Maple", `${PAGE.theyGot("Sergeant")} ${PAGE.wasTaken("Private", false)}`), PAGE.nothingFor("Maple"),
    PAGE.updatedHeld("Maple", PAGE.staffWhy.banned), PAGE.updatedGated("Maple"), PAGE.hasntLinked("Maple"), PAGE.left("Maple"), PAGE.letInDone("Maple"), PAGE.letInBusy("Maple"),
    PAGE.rankDone("Maple", "Sergeant", true), PAGE.rankSame("Maple", "Sergeant"), PAGE.everyoneStarted(30, true), PAGE.gamePosted];
  assert.ok(observedWords.size >= 30, "the methods exercised their answers");
  assert.deepEqual(all.flatMap(words => wordProblems(words).map(problem => ({ words, problem }))), []);
});

// Code review and security, round 1.
test("a key Roblox refuses at a page press is done words, and the refusal is kept for the Ranking tile; a pause too; a change that goes through clears it", options, async () => {
  const w = await start();
  try {
    w.rig.secrets.add("ROBLOX_API_KEY");
    w.roblox.setRankFails = "Roblox refused the API key supplied for this group";
    done(await method(w, "rank", rank(w)), PAGE.rankKeyRefused);
    assert.equal(w.rig.query("select n from roblox_counters where name = 'key_refused:ROBLOX_API_KEY'").length, 1, "the refusal is kept");
    const tile = async () => ((await w.rig.pageAs("owner", "data", "roblox_overview")).outcome.result as { ranking: { text: string } }).ranking.text;
    assert.equal(await tile(), PAGE.ranking.refused);
    w.roblox.setRankFails = "Safety limits stopped this bot's rank changes";
    const paused = await method(w, "rank", rank(w));
    ok(paused); assert.match((paused.outcome.result as { done: string }).done, /^The rank didn't change\. Rank changes are paused for /);
    assert.equal(await tile(), PAGE.ranking.paused);
    w.rig.exec("delete from roblox_counters where name = 'key_paused'");
    w.roblox.setRankFails = null;
    // The key works again: even a press that leaves the rank where it is clears the refusal.
    done(await method(w, "rank", { member: w.seed.plain.id, rank: w.seed.plain.rank }), PAGE.rankSame(w.seed.plain.name, "Sergeant"));
    assert.equal(w.rig.query("select n from roblox_counters where name = 'key_refused:ROBLOX_API_KEY'").length, 0);
    assert.notEqual(await tile(), PAGE.ranking.refused);
  } finally { w.rig.close(); }
});

test("Roblox busy after a rank change keeps the change and its record, and says the roles follow", options, async () => {
  const w = await start();
  try {
    w.rig.secrets.add("ROBLOX_API_KEY");
    const groups = w.roblox.groups.bind(w.roblox);
    w.roblox.groups = async user => { if (w.roblox.changes.length) throw new Error("Roblox didn't answer"); return groups(user); };
    done(await method(w, "rank", { ...rank(w), reason: "Passed the course" }), PAGE.rankDoneLater(w.seed.plain.name, "Staff Sergeant"));
    assert.equal(w.roblox.rankOf(w.seed.plain.roblox, GROUP), 60);
    assert.equal(w.rig.query("select * from roblox_ranks where roblox_id = ? and to_rank = 60 and reason = 'Passed the course'", w.seed.plain.roblox).length, 1, "the rank log row is kept");
  } finally { w.rig.close(); }
});

test("a save changes only the fields its Form sent or listed as left empty; an older page without a field never clears it", options, async () => {
  const w = await start();
  try {
    const saved = () => JSON.parse(w.rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'roblox'", IDS.guildA)[0]!.value);
    done(await method(w, "settings", { action: "logs", roblox_showRobloxChanges: false }), PAGE.saved);
    assert.deepEqual([saved().logChannel, saved().rankLog, saved().showRobloxChanges], [LOG, RANKS, false]);
    done(await method(w, "settings", { action: "logs", roblox_showRobloxChanges: false, roblox_rankLog: RANKS, sent: ["roblox_logChannel", "roblox_rankLog"] }), PAGE.saved);
    assert.deepEqual([saved().logChannel, saved().rankLog], [null, RANKS]);
  } finally { w.rig.close(); }
});

test("Update roles says which roles Discord refused, and a Key name outside ROBLOX_ is a /settings problem and no key", options, async () => {
  const w = await start();
  try {
    w.roblox.join(w.seed.plain.roblox, GROUP, 60);
    w.rig.refuseRoles.set(ROLE.staffSergeant, "Missing Permissions");
    const run = await method(w, "update", member(w));
    ok(run);
    assert.match((run.outcome.result as { done: string }).done, /The bot couldn't give Staff Sergeant, because its role is below it\. The Roles tab has the steps\.$/);
    w.rig.refuseRoles.clear();
    ok(await w.rig.click("core:s:ask:roblox:keyName", { user: ada, modal: "core-text", fields: { value: "OPENAI_API_KEY" } }));
    assert.deepEqual(w.rig.query<{ purpose: string }>("select purpose from core_problems where module = 'roblox' and purpose = 'roblox-keyname'").length, 1);
    const overview = (await w.rig.pageAs("owner", "data", "roblox_overview")).outcome.result as { ranking: { text: string; line: string } };
    assert.deepEqual([overview.ranking.text, overview.ranking.line], [PAGE.ranking.noKey, PAGE.key.badName]);
  } finally { w.rig.close(); }
});

// Security round 2.
test("a Key name is never one of the platform's own secret names, ROBLOX_API_KEY (the Open Cloud key's) aside", () => {
  assert.deepEqual(NON_FETCH_SECRETS.filter(validKeyName), ["ROBLOX_API_KEY"]);
  assert.equal(validKeyName("ROBLOX_GROUP_TWO"), true);
});

test("Change rank sends the rank the window showed; just after the bot's own change, the rank it set counts as shown", options, async () => {
  const w = await start();
  try {
    w.rig.secrets.add("ROBLOX_API_KEY");
    const shown = async () => ((await w.rig.pageAs("owner", "data", "roblox_members", member(w))).outcome.result as { person: { rank_now?: number } }).person.rank_now;
    assert.equal(await shown(), w.seed.plain.rank);
    done(await method(w, "rank", { ...rank(w), from: w.seed.plain.rank }), PAGE.rankDone(w.seed.plain.name, "Staff Sergeant", true));
    assert.equal(await shown(), 60);
    // Roblox's read can still say the old rank for a while after a change: the bot's own 60 is what the window showed.
    w.roblox.join(w.seed.plain.roblox, GROUP, w.seed.plain.rank);
    done(await method(w, "rank", { ...member(w), rank: 40, from: 60 }), PAGE.rankDone(w.seed.plain.name, "Corporal", true));
    assert.equal(w.roblox.rankOf(w.seed.plain.roblox, GROUP), 40);
    // Once that hold is over, a rank Roblox changed since the window opened is refused, and nothing is asked of it.
    w.rig.exec("update roblox_people set ranked_at = 0 where user_id = ?", w.seed.plain.id);
    w.roblox.join(w.seed.plain.roblox, GROUP, 10);
    const changes = w.roblox.changes.length;
    const stale = await method(w, "rank", { ...member(w), rank: 50, from: 40 });
    assert.deepEqual([stale.outcome.ok, stale.outcome.reason, stale.outcome.error], [false, "refused", PAGE.rankChangedSince]);
    assert.equal(w.roblox.changes.length, changes);
    assert.equal(w.roblox.rankOf(w.seed.plain.roblox, GROUP), 10);
  } finally { w.rig.close(); }
});

// Security round 3.
test("the page's Game saves wait GAME_SAVE_MS per presser, as each changed Game asks Roblox for it; another manager can save", options, async () => {
  const w = await start();
  try {
    gameFound(w.roblox);
    done(await method(w, "settings", { action: "game", roblox_game: "6789", roblox_gameChannel: GAME_CHANNEL }), PAGE.saved);
    const asked = w.roblox.calls.length, before = rows(w.rig);
    const again = await method(w, "settings", { action: "game", roblox_game: "6790", roblox_gameChannel: GAME_CHANNEL });
    assert.deepEqual([again.outcome.ok, again.outcome.reason], [false, "refused"]);
    const seconds = Number(/in (\d+) seconds?\.$/.exec(again.outcome.error ?? "")?.[1]);
    assert.ok(seconds >= 1 && seconds <= GAME_SAVE_MS / 1000, again.outcome.error);
    assert.equal(again.outcome.error, PAGE.gameCooldown(seconds));
    observedWords.add(PAGE.gameCooldown(seconds));
    assert.equal(w.roblox.calls.length, asked, "Roblox is asked nothing");
    assert.deepEqual(rows(w.rig), before);
    // Another manager's save waits on their own presses only.
    done(await method(w, "settings", { action: "game", roblox_game: "6789", roblox_gameChannel: GAME_CHANNEL }, "manager"), PAGE.saved);
  } finally { w.rig.close(); }
});

// Security round 4: a Game Roblox can't take keeps the save's wait (done words), so made-up games can't loop.
for (const [why, game, words, prepare] of [
  ["a game that doesn't exist", "9999", PAGE.gameNotFound, (_w: World) => {}],
  ["ER:LC's own place", String(ERLC_PLACE), PAGE.gameErlc, (_w: World) => {}],
  ["Roblox busy", "9999", PAGE.busy, (w: World) => { w.roblox.game = async () => { throw new Error("Roblox didn't answer"); }; }],
] as const) test(`a Game save with ${why} saves nothing, says so in done words, and keeps the wait: a second save within GAME_SAVE_MS waits`, options, async () => {
  const w = await start();
  try {
    prepare(w);
    const before = rows(w.rig);
    done(await method(w, "settings", { action: "game", roblox_game: game, roblox_gameChannel: IDS.general }), PAGE.gameNotSaved(words));
    assert.deepEqual(rows(w.rig), before, "nothing saved");
    assert.equal(w.rig.query("select * from core_cooldowns where name like '%page-game%'").length, 1, "the wait is kept");
    const asked = w.roblox.calls.length;
    const again = await method(w, "settings", { action: "game", roblox_game: "9998" });
    assert.deepEqual([again.outcome.ok, again.outcome.reason], [false, "refused"]);
    assert.match(again.outcome.error ?? "", /^You saved the game a moment ago\. Try again in \d+ seconds?\.$/);
    assert.equal(w.roblox.calls.length, asked, "Roblox is asked nothing");
    assert.deepEqual(rows(w.rig), before);
  } finally { w.rig.close(); }
});
