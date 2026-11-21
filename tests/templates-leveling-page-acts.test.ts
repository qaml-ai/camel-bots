// Leveling's dashboard methods against their Discord twins (templates/lib/leveling/dashboard.ts): each runs on one rig
// and the command or button it stands for on another seeded the same way, and both leave the same rows, the same walk
// and the same role changes. The page says it in names where the card says it in mentions. Every refusal has its own
// words, and none of them holds Discord markup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { ABSENT, act, BOTS, openedWith, plainWords, refused, rigWith, roleCalls, ROLES, save, skip, stateOf } from "./templates-leveling-page-rig.ts";
import { PAGE, REFUSED_MS, TEXT, WALK_ROLES_A_RUN, MAX_REWARDS } from "../templates/lib/leveling/config.ts";
import { resetWords } from "../templates/lib/leveling/admin.ts";
import { progress } from "../templates/lib/leveling/xp.ts";

const options = { skip, timeout: 300_000 };
const A = IDS.guildA;
const ADA = { id: IDS.ada, name: "Ada" }, BO = { id: IDS.bo, name: "Bo" }, CY = { id: IDS.cy, name: "Cy" };
const opened: TemplateRig[] = [];
test.after(() => { for (const rig of opened) rig.close(); });

const ok = (run: Run | undefined) => assert.equal(run?.outcome.ok, true, `${run?.outcome.error}\n${run?.logs.join("\n")}`);
const replyOf = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message)).join("\n");
const rows = (rig: TemplateRig) => rig.query<{ user_id: string; xp: number; level: number; was_level: number }>("select user_id, xp, level, was_level from leveling_members where guild_id = ? order by user_id", A);
const rewardRows = (rig: TemplateRig) => rig.query("select level, role_id, role_name from leveling_rewards where guild_id = ? order by level", A);
/** The server's walk as ctx.kv keeps it (its table comes with the first event that uses it). */
const walkOf = (rig: TemplateRig) => rig.query("select 1 from sqlite_master where name = 'kv'").length
  ? rig.query<{ value: string }>("select value from kv where key = ?", `leveling:walk:${A}`)[0]?.value ?? null : null;
const held = (rig: TemplateRig, user: string) => [...rig.roles.get(user) ?? []].sort();
const count = (rig: TemplateRig, table: string, where = "") => Number(rig.query<{ n: number }>(`select count(*) as n from ${table} ${where}`)[0]!.n);
/** The card's words, with each mention said as the page says it. */
const named = (text: string, names: Record<string, string>) => text.replace(/<@&?(\d+)>/g, (_, id: string) => names[id] ?? id);

async function finishWalk(rig: TemplateRig) {
  for (let n = 0; n < 200 && count(rig, "core_timers", "where module = 'leveling' and kind = 'walk'"); n++) ok(await rig.alarm());
  assert.equal(count(rig, "core_timers", "where module = 'leveling' and kind = 'walk'"), 0, "the walk finished");
}

/**
 * Guild A with real reward roles: Bronze at 1, Silver at 3, Gold at 5. Ada is level 6 with all three, Bo level 1 with
 * Bronze; Cy has no XP. Both rigs get it.
 */
async function twin(options: { gap?: boolean } = {}): Promise<TemplateRig> {
  const rig = await rigWith("server", ["leveling"], options);
  opened.push(rig);
  ok(await rig.message("hi"));
  rig.exec("delete from leveling_members where guild_id = ?", A);
  for (const [user, name, xp] of [[IDS.ada, "Ada", 2000], [IDS.bo, "Bo", 150]] as const) {
    rig.exec("insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, ?, ?, ?)", A, user, name, xp, progress(xp).level);
  }
  for (const [level, role] of [[1, ROLES.bronze], [3, ROLES.silver], [5, ROLES.gold]] as const) {
    rig.exec("insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, ?, ?, ?)", A, level, role.id, role.name);
  }
  rig.roles.set(IDS.ada, new Set([ROLES.bronze.id, ROLES.silver.id, ROLES.gold.id]));
  rig.roles.set(IDS.bo, new Set([ROLES.bronze.id]));
  return rig;
}
const twins = async () => [await twin(), await twin()] as const;

/** The same of everything the module keeps, and of who holds which role, on both rigs. */
function same(card: TemplateRig, page: TemplateRig, what: string) {
  assert.deepEqual(rows(page), rows(card), `${what}: the members' rows`);
  assert.deepEqual(rewardRows(page), rewardRows(card), `${what}: the rewards`);
  assert.deepEqual(walkOf(page), walkOf(card), `${what}: the walk`);
  for (const user of [IDS.ada, IDS.bo, IDS.cy]) assert.deepEqual(held(page, user), held(card, user), `${what}: ${user}'s roles`);
}

// ── XP ──

test("Give, Take, Set and Reset from the page do what /xp does: the same row, the same role changes, and the card's words with their name for the mention", options, async () => {
  const [card, page] = await twins();
  const steps: Array<[string, { id: string; name: string }, number | undefined]> = [["give", BO, 500], ["take", BO, 200], ["set", CY, 1300], ["give", ADA, 10_000_000], ["take", ADA, 3_000], ["reset", BO, undefined]];
  for (const [action, who, amount] of steps) {
    const what = `${action} ${who.name} ${amount ?? ""}`;
    const said = await card.command("xp", { action, member: who.id, ...(amount !== undefined ? { amount } : {}) });
    ok(said);
    // A member window's buttons send `action` and the row's `target`; the XP form sends its `change` and picked `leveling_member`.
    // Giving 10,000,000 to someone with XP stops at the most anyone can have, on both.
    const args = { ...(who === CY ? { change: action, leveling_member: who.id } : { action, target: who.id }), ...(amount !== undefined ? { amount } : {}) };
    const { run, done } = await act(page, "xp", args);
    assert.equal(done, named(replyOf(said), { [who.id]: who.name }), what);
    assert.deepEqual(roleCalls(run), roleCalls(said), `${what}: role changes`);
    same(card, page, what);
  }
  assert.deepEqual(held(page, IDS.cy), [ROLES.bronze.id, ROLES.silver.id, ROLES.gold.id].sort(), "Cy, set to level 6, has every reward");
  assert.deepEqual(held(page, IDS.bo), [], "Bo, reset, has none");
});

test("Reset everyone's XP from the page does what the card's Reset everyone does: the same zeroing, the same walk taking rewards back, and the card's own words", options, async () => {
  const [card, page] = await twins();
  const asked = await card.command("xp", { action: "reset" });
  const pressed = await card.click("leveling:reset-all", { messageId: card.lastMessageId(asked) });
  ok(pressed);
  const { done } = await act(page, "xp", { action: "everyone" });
  assert.equal(done, resetWords({ count: 2, remaining: 0, taking: true }));
  assert.ok(textOf(lastMessage(pressed)).includes(done), `the card says it too: ${textOf(lastMessage(pressed))}`);
  same(card, page, "after the press");
  await finishWalk(card);
  await finishWalk(page);
  same(card, page, "after the walk");
  assert.deepEqual([held(page, IDS.ada), held(page, IDS.bo), rows(page)], [[], [], []]);
  // Nobody left to reset: the card's words.
  const again = await card.click("leveling:reset-all", { messageId: card.lastMessageId(asked) });
  assert.equal(replyOf(again), TEXT.nobodyToReset);
  refused(await page.pageAs("owner", "method", "leveling_xp", { action: "everyone" }), TEXT.nobodyToReset);
});

test("the XP method's refusals: nobody picked, two people at once, someone not in the server, a bot, Discord busy; an amount past 10,000,000 never reaches the bot; nothing changes", options, async () => {
  const page = await twin();
  const before = stateOf(page);
  refused(await page.pageAs("owner", "method", "leveling_xp", { action: "give", amount: 5 }), PAGE.pickMember);
  refused(await page.pageAs("owner", "method", "leveling_xp", { action: "give", amount: 5, target: IDS.bo, leveling_member: IDS.cy }), PAGE.reload);
  refused(await page.pageAs("owner", "method", "leveling_xp", { action: "give", change: "give", amount: 5, target: IDS.bo }), PAGE.reload);
  refused(await page.pageAs("owner", "method", "leveling_xp", { amount: 5, target: IDS.bo }), PAGE.reload);
  refused(await page.pageAs("owner", "method", "leveling_xp", { action: "everyone", target: IDS.bo }), PAGE.reload);
  refused(await page.pageAs("owner", "method", "leveling_xp", { action: "give", amount: 5, target: "12345" }), PAGE.reload);
  ABSENT.add("300000000000000077");
  BOTS.add("300000000000000078");
  try {
    refused(await page.pageAs("owner", "method", "leveling_xp", { action: "give", amount: 5, target: "300000000000000077" }), PAGE.notIn);
    refused(await page.pageAs("owner", "method", "leveling_xp", { action: "set", amount: 5, leveling_member: "300000000000000078" }), TEXT.botsNoXp);
  } finally { ABSENT.clear(); BOTS.clear(); }
  page.refusals.set("fetchMember", "rate limited (try it again later)");
  try { refused(await page.pageAs("owner", "method", "leveling_xp", { action: "give", amount: 5, target: IDS.bo }), TEXT.busy); }
  finally { page.refusals.delete("fetchMember"); }
  const over = await page.pageAs("owner", "method", "leveling_xp", { action: "give", amount: 10_000_001, target: IDS.bo });
  assert.equal(over.outcome.reason, "request", "camel's own no: the input's bound");
  assert.equal(stateOf(page), before, "nothing changed");
});

// ── Rewards ──

test("Add a reward and a row's Change (a different role, or remove the reward) do what /level-reward does: the same rewards, the same walk and the same roles once it's done; the page names the role", options, async () => {
  const [card, page] = await twins();
  const walking = PAGE.rewardWalk.replace("{rate}", String(WALK_ROLES_A_RUN));
  const steps: Array<[string, number, string | null, string]> = [
    ["add", 2, ROLES.helper.id, `Level 2 gives Helper now. ${walking} ${PAGE.keepAbove}`],
    ["change", 3, ROLES.high.id, `Level 3 gives Above Helper now. ${walking} ${PAGE.keepAbove}`],
    ["remove", 1, null, `Level 1 gives no role now. ${walking}`],
  ];
  // Gold is level 5's: changing level 3 to it is refused on both, in each one's words.
  const goldTaken = await card.command("level-reward", { level: 3, role: ROLES.gold.id });
  assert.equal(replyOf(goldTaken), `<@&${ROLES.gold.id}> is already the reward for level 5. Remove it there first.`);
  refused(await page.pageAs("owner", "method", "leveling_reward", { action: "change", level: 3, leveling_role: ROLES.gold.id }), "Gold is already the reward for level 5. Remove it there first.");
  for (const [action, level, role, words] of steps) {
    ok(await card.command("level-reward", { level, ...(role ? { role } : {}) }));
    // Add a reward sends `action`; a row's Change sends its pick as `what`.
    const { done } = await act(page, "reward", { ...(action === "add" ? { action } : { what: action }), level, ...(role ? { leveling_role: role } : {}) });
    assert.equal(done, words, `${action} ${level}`);
    same(card, page, `${action} ${level}`);
  }
  await finishWalk(card);
  await finishWalk(page);
  same(card, page, "after the walks");
  assert.deepEqual(rewardRows(page), [
    { level: 2, role_id: ROLES.helper.id, role_name: "Helper" }, { level: 3, role_id: ROLES.high.id, role_name: "Above Helper" }, { level: 5, role_id: ROLES.gold.id, role_name: "Gold" },
  ]);
  assert.deepEqual(held(page, IDS.ada), [ROLES.gold.id, ROLES.helper.id, ROLES.high.id].sort(), "Ada, level 6: Helper and Above Helper added, Silver taken back, Bronze's reward gone");
});

test("a row's Change moves its reward to another level as /level-reward with no role at the old level, then with the role at the new one, does: the same rewards, walk and roles; a move the second step refuses changes nothing", options, async () => {
  const [card, page] = await twins();
  const walking = PAGE.rewardWalk.replace("{rate}", String(WALK_ROLES_A_RUN));
  // Silver from level 3 to level 6: Ada (level 6) keeps it, and Bo (level 1) never had it.
  ok(await card.command("level-reward", { level: 3 }));
  ok(await card.command("level-reward", { level: 6, role: ROLES.silver.id }));
  const { done } = await act(page, "reward", { what: "change", level: 3, new_level: 6, leveling_role: ROLES.silver.id });
  assert.equal(done, `Silver is the reward for level 6 now, not level 3. ${walking} ${PAGE.keepAbove}`);
  plainWords(done, "moved");
  same(card, page, "moved");
  await finishWalk(card);
  await finishWalk(page);
  same(card, page, "after the walks");
  assert.deepEqual(rewardRows(page), [
    { level: 1, role_id: ROLES.bronze.id, role_name: "Bronze" }, { level: 5, role_id: ROLES.gold.id, role_name: "Gold" }, { level: 6, role_id: ROLES.silver.id, role_name: "Silver" },
  ]);
  // Level 5's reward to level 7 with a bot's role: the second step's check refuses, and the first step is undone.
  const before = stateOf(page);
  refused(await page.pageAs("owner", "method", "leveling_reward", { what: "change", level: 5, new_level: 7, leveling_role: ROLES.managed.id }),
    "Some Bot belongs to Discord or a bot. Nobody can give it, so pick another role.");
  assert.equal(stateOf(page), before, "nothing changed");
});

test("the page keeps a 3-second gap between one person's XP changes, reward changes (the reward-mode switch's too) and Check reward roles: a press inside it is refused in plain words and changes nothing, a refusal leaves no gap, and another person has their own", options, async () => {
  const page = await twin({ gap: true });
  const gapOver = () => page.exec("update core_cooldowns set until = 0 where guild = ? and module = 'leveling'", A);
  const give = { action: "give", target: IDS.bo, amount: 5 };
  await act(page, "xp", give);
  let before = stateOf(page);
  refused(await page.pageAs("owner", "method", "leveling_xp", give), PAGE.oneAtATime);
  assert.equal(stateOf(page), before, "the second XP change changed nothing");
  plainWords(PAGE.oneAtATime, "the gap's words");
  // Bo (Manage Server) has his own gap.
  await act(page, "xp", { action: "give", target: IDS.ada, amount: 5 }, "manager");
  // A refusal takes no gap: Ada's next press goes through at once.
  gapOver();
  BOTS.add("300000000000000078");
  try { refused(await page.pageAs("owner", "method", "leveling_xp", { action: "set", amount: 5, target: "300000000000000078" }), TEXT.botsNoXp); }
  finally { BOTS.clear(); }
  await act(page, "xp", give);
  // Reward changes and Check reward roles keep a gap of their own each.
  await act(page, "reward", { action: "add", level: 7, leveling_role: ROLES.green.id });
  before = stateOf(page);
  refused(await page.pageAs("owner", "method", "leveling_reward", { action: "add", level: 8, leveling_role: ROLES.helper.id }), PAGE.oneAtATime);
  assert.equal(stateOf(page), before, "the second reward change changed nothing");
  await act(page, "settings", { what: "recheck" });
  refused(await page.pageAs("owner", "method", "leveling_settings", { what: "recheck" }), PAGE.oneAtATime);
  gapOver();
  await act(page, "settings", { what: "recheck" });
  // The reward-mode switch restarts the walk, so it keeps the reward changes' gap: a flip back at once is refused.
  gapOver();
  await act(page, "settings", { what: "rewards", replace: true });
  before = stateOf(page);
  refused(await page.pageAs("owner", "method", "leveling_settings", { what: "rewards", replace: false }), PAGE.oneAtATime);
  assert.equal(stateOf(page), before, "the second flip changed nothing");
  refused(await page.pageAs("owner", "method", "leveling_reward", { action: "add", level: 8, leveling_role: ROLES.helper.id }), PAGE.oneAtATime);
  gapOver();
  await act(page, "settings", { what: "rewards", replace: false });
});

test("a role Discord refused stays marked for its 10 minutes: Check reward roles, a reward's move and the reward-mode switch each restart the walk, and none asks Discord for it; the walk asks once the mark runs out", options, async () => {
  const page = await twin();
  const marks = () => JSON.parse(page.query<{ value: string }>("select value from kv where key = ?", `leveling:refused:${A}`)[0]?.value ?? "{}") as Record<string, number>;
  const walkTimers = () => count(page, "core_timers", "where module = 'leveling' and kind = 'walk'");
  // Bo to level 3: Discord refuses Silver once, and it is marked.
  page.refuseRoles.set(ROLES.silver.id, "Missing Permissions");
  const first = await act(page, "xp", { action: "set", target: IDS.bo, amount: 500 });
  assert.deepEqual(roleCalls(first.run), [`+${ROLES.silver.id} ${IDS.bo}`]);
  const marked = marks()[ROLES.silver.id]!;
  assert.ok(marked);
  const start = page.runs.length;
  // A move sets the walk twice in one event, so the alarm can come a few milliseconds before the timer (it would set
  // itself again): each walk is made due now.
  const walk = async (waits = true) => {
    assert.equal(walkTimers(), 1, "a walk is set");
    page.exec("update core_timers set due = 0 where module = 'leveling' and kind = 'walk'");
    ok(await page.alarm());
    assert.equal(walkTimers(), waits ? 1 : 0, waits ? "the walk waits for the mark, with its timer" : "the walk is done");
  };
  for (let i = 0; i < 2; i++) {
    const { done } = await act(page, "settings", { what: "recheck" });
    assert.equal(done, `${TEXT.recheckWalk.replace("{rate}", String(WALK_ROLES_A_RUN))} ${TEXT.recheckMarked}`);
    plainWords(done, "Check reward roles with a role marked");
    await walk();
  }
  // Silver to level 4 (Ada has it, Bo is level 3: nobody needs it) and back, then both reward modes.
  await act(page, "reward", { what: "change", level: 3, new_level: 4, leveling_role: ROLES.silver.id });
  await walk(false);
  await act(page, "reward", { what: "change", level: 4, new_level: 3, leveling_role: ROLES.silver.id });
  await walk();
  for (const replace of [true, false]) {
    await act(page, "settings", { what: "rewards", replace });
    await walk();
  }
  const asked = page.runs.slice(start).flatMap(run => roleCalls(run)).filter(call => call.includes(ROLES.silver.id));
  assert.deepEqual(asked, [], "nothing asks Discord for Silver");
  assert.deepEqual(marks(), { [ROLES.silver.id]: marked }, "the first refusal's mark, kept");
  // The walk waits for the mark to run out, then asks Discord once (it still refuses) and stops, with no timer.
  assert.equal(walkTimers(), 1);
  assert.ok(Number(page.query<{ due: number }>("select due from core_timers where module = 'leveling' and kind = 'walk'")[0]!.due) >= marked + REFUSED_MS);
  page.exec("update kv set value = ? where key = ?", JSON.stringify({ [ROLES.silver.id]: marked - REFUSED_MS }), `leveling:refused:${A}`);
  page.exec("update core_timers set due = 0 where module = 'leveling'");
  const after = (await page.alarm())!; ok(after);
  assert.deepEqual(roleCalls(after), [`+${ROLES.silver.id} ${IDS.bo}`]);
  assert.equal(walkTimers(), 0);
});

test("a reward's refusals, each in the card's words with the role's name: the everyone role, one that is another level's, a bot's role, staff powers, a role that's gone, Discord busy, too many; and a row's reward removed since", options, async () => {
  const [card, page] = await twins();
  const tries: Array<[string, Record<string, unknown>, string, Record<string, string | number> | null]> = [
    ["the everyone role", { action: "add", level: 7, leveling_role: A }, TEXT.everyoneRole, { level: 7, role: A }],
    ["another level's", { action: "add", level: 7, leveling_role: ROLES.bronze.id }, "Bronze is already the reward for level 1. Remove it there first.", { level: 7, role: ROLES.bronze.id }],
    ["a bot's role", { action: "add", level: 7, leveling_role: ROLES.managed.id }, "Some Bot belongs to Discord or a bot. Nobody can give it, so pick another role.", { level: 7, role: ROLES.managed.id }],
    ["staff powers", { action: "add", level: 7, leveling_role: ROLES.powers.id }, "Mods has staff powers, so chatting shouldn't earn it. Pick another role.", { level: 7, role: ROLES.powers.id }],
    ["a role that's gone", { action: "add", level: 7, leveling_role: "400000000000000099" }, TEXT.roleMissing, { level: 7, role: "400000000000000099" }],
    // Discord would refuse to give a role at or above the bot's own.
    ["above the bot's role", { action: "add", level: 7, leveling_role: ROLES.top.id }, "Above the bot isn't below the bot's role, so the bot can't give it. Move the bot's role above it in Server Settings, or pick a lower role.", { level: 7, role: ROLES.top.id }],
    ["removed since", { action: "remove", level: 7 }, PAGE.rewardGone, null],
    ["changed since", { action: "change", level: 7, leveling_role: ROLES.helper.id }, PAGE.changeGone, null],
    // A row's Change with "Give a different role" picked and no role.
    ["no role picked", { what: "change", level: 1 }, PAGE.pickRole, null],
    ["no role to add", { action: "add", level: 7 }, PAGE.pickRole, null],
    // A row's Change sends its pick as `what`, Add a reward its `action`: never both, never neither.
    ["both", { action: "add", what: "remove", level: 1 }, PAGE.reload, null],
    ["neither", { level: 1 }, PAGE.reload, null],
    // A new level comes only with a row's "Change its role or level".
    ["a new level with remove", { what: "remove", level: 1, new_level: 2 }, PAGE.reload, null],
    ["a new level with add", { action: "add", level: 7, new_level: 8, leveling_role: ROLES.green.id }, PAGE.reload, null],
  ];
  const before = stateOf(page);
  const names: Record<string, string> = Object.fromEntries(Object.values(ROLES).map(role => [role.id, role.name]));
  for (const [what, args, words, command] of tries) {
    refused(await page.pageAs("owner", "method", "leveling_reward", args), words);
    if (command) assert.equal(named(replyOf(await card.command("level-reward", command)), names), words, `${what}: the card's words`);
    plainWords(words, what);
  }
  // Discord busy, and too many rewards.
  page.refusals.set("listRoles", "rate limited (try it again later)");
  try { refused(await page.pageAs("owner", "method", "leveling_reward", { action: "add", level: 7, leveling_role: ROLES.green.id }), TEXT.busy); }
  finally { page.refusals.delete("listRoles"); }
  for (let level = 10; level < 10 + MAX_REWARDS - 3; level++) page.exec("insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, ?, ?, 'R')", A, level, `4100000000000000${String(level).padStart(2, "0")}`);
  refused(await page.pageAs("owner", "method", "leveling_reward", { action: "add", level: 8, leveling_role: ROLES.green.id }), `A server can have ${MAX_REWARDS} role rewards. Remove one first.`);
  page.exec("delete from leveling_rewards where guild_id = ? and level >= 10", A);
  assert.equal(stateOf(page), before, "nothing changed");
});

test("someone with Manage Server and Manage Roles who doesn't own the server (Bo, whose highest role is Helper) picks only roles below his own and can't change a reward above it, as on /level-reward; one below it goes through on both", options, async () => {
  const [card, page] = await twins();
  for (const rig of [card, page]) {
    rig.roles.set(IDS.bo, new Set([ROLES.helper.id]));
    rig.inServer.set(`${A}:${IDS.bo}`, ["manageServer", "manageRoles"]);
    rig.exec("insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, 9, ?, 'Some Bot')", A, ROLES.managed.id);
  }
  const asBo = { user: BO, permissions: ["manageRoles" as const] };
  const before = stateOf(page);
  refused(await page.pageAs("manager", "method", "leveling_reward", { action: "add", level: 8, leveling_role: ROLES.high.id }), TEXT.belowYours);
  assert.equal(replyOf(await card.command("level-reward", { level: 8, role: ROLES.high.id }, asBo)), TEXT.belowYours);
  refused(await page.pageAs("manager", "method", "leveling_reward", { action: "change", level: 9, leveling_role: ROLES.green.id }), TEXT.belowYoursOld);
  refused(await page.pageAs("manager", "method", "leveling_reward", { action: "remove", level: 9 }), TEXT.belowYoursOld);
  assert.equal(replyOf(await card.command("level-reward", { level: 9 }, asBo)), TEXT.belowYoursOld);
  assert.equal(stateOf(page), before, "nothing changed");
  ok(await card.command("level-reward", { level: 8, role: ROLES.green.id }, asBo));
  const { done } = await act(page, "reward", { action: "add", level: 8, leveling_role: ROLES.green.id }, "manager");
  assert.equal(done, `Level 8 gives Green now. ${PAGE.rewardWalk.replace("{rate}", String(WALK_ROLES_A_RUN))} ${PAGE.keepAbove}`);
  same(card, page, "Bo's reward");
});

// ── Settings ──

test("Check reward roles does what /settings' Recheck does: the problem cleared, the walk started over with the same state, and its words; with no rewards it says there's nothing to check", options, async () => {
  const [card, page] = await twins();
  for (const rig of [card, page]) {
    rig.exec("insert into core_problems (guild, module, purpose, channel_id, failures, kind, detail, at) values (?, 'leveling', 'Reward roles', '', 1, 'other', 'x', ?)", A, Date.now());
    // ctx.kv makes its table in the first event that uses it.
    rig.exec("create table if not exists kv (key text primary key not null, value text not null)");
    rig.exec("insert into kv (key, value) values (?, ?)", `leveling:role-problem:${A}`, JSON.stringify(ROLES.gold.id));
  }
  ok(await card.click("core:s:recheck:leveling:Reward roles"));
  const { done } = await act(page, "settings", { what: "recheck" });
  assert.equal(done, TEXT.recheckWalk.replace("{rate}", String(WALK_ROLES_A_RUN)));
  same(card, page, "after Recheck");
  for (const rig of [card, page]) {
    assert.equal(count(rig, "core_problems", "where module = 'leveling'"), 0);
    assert.equal(count(rig, "kv", `where key = 'leveling:role-problem:${A}'`), 0);
  }
  // Pressed while that walk runs: it starts over, as /settings' does.
  ok(await card.click("core:s:recheck:leveling:Reward roles"));
  await act(page, "settings", { what: "recheck" });
  same(card, page, "pressed again");
  await finishWalk(page);
  page.exec("delete from leveling_rewards where guild_id = ?", A);
  assert.equal((await act(page, "settings", { what: "recheck" })).done, PAGE.nothingToCheck);
  refused(await page.pageAs("owner", "method", "leveling_settings", { what: "recheck", xpMin: 5 }), PAGE.reload);
});

const setOf = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'leveling'", A)[0]?.value ?? "{}");

/** The Discord reads a settings save made: core.checkSettingIn's, for a channel or role setting that changed. */
const settingReads = (run: Run) => run.calls.filter(call => ["listChannels", "getChannel", "listRoles", "getRole"].includes(call.method)).map(call => call.method);

/**
 * The test server's channels, as core.checkSettingIn reads them (the test server lists none by itself): three text
 * channels and the voice channel Lounge, in whichever server is asked. Put back after.
 */
async function withChannels<T>(run: () => Promise<T>): Promise<T> {
  const listChannels = RecordingDiscordHost.prototype.listChannels;
  RecordingDiscordHost.prototype.listChannels = async function (guild) {
    return ([[IDS.general, "text"], [IDS.levels, "text"], [IDS.spam, "text"], [IDS.lounge, "voice"]] as const).map(([id, type], position) =>
      ({ id, guild: String(guild ?? A), name: `c${position}`, type, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
  try { return await run(); } finally { RecordingDiscordHost.prototype.listChannels = listChannels; }
}

test("each settings form saves as /settings does: the same values, the module's settingsChanged (a new reward mode walks), Nothing changed when nothing did", options, () => withChannels(async () => {
  const [card, page] = await twins();
  // /settings: one setting a click or a form.
  ok(await card.click("core:s:ask:leveling:xpMin", { modal: "core:s:ask:leveling:xpMin", fields: { value: "40" } }));
  ok(await card.click("core:s:ask:leveling:xpMax", { modal: "core:s:ask:leveling:xpMax", fields: { value: "30" } }));
  ok(await card.click("core:s:ask:leveling:cooldown", { modal: "core:s:ask:leveling:cooldown", fields: { value: "2m" } }));
  ok(await card.click("core:s:set:leveling:bonusRoles", { values: [ROLES.silver.id] }));
  ok(await card.click("core:s:set:leveling:ignoredChannels", { values: [IDS.spam] }));
  const earning = await save(page, "earning", {
    xpMin: 40, xpMax: 30, leveling_cooldown: 120_000, leveling_bonusRoles: [ROLES.silver.id], bonusMultiplier: 2, leveling_ignoredChannels: [IDS.spam], leveling_ignoredRoles: [],
  });
  assert.equal(earning.done, PAGE.saved);
  assert.deepEqual(setOf(page), setOf(card), "least above most is kept, as /settings keeps it");
  assert.equal((await save(page, "earning", { xpMin: 40, xpMax: 30, leveling_cooldown: 120_000, leveling_bonusRoles: [ROLES.silver.id], bonusMultiplier: 2, leveling_ignoredChannels: [IDS.spam], leveling_ignoredRoles: [] })).done, PAGE.unchanged);
  // The messages form: an emptied message is the default, an emptied channel is where they leveled up.
  ok(await card.click("core:s:set:leveling:channel", { values: [IDS.levels] }));
  await save(page, "messages", { announceLevels: "every", message: "Hi {user}", leveling_channel: IDS.levels });
  await save(page, "messages", { announceLevels: "five" });
  assert.deepEqual([setOf(page).channel, setOf(page).message, setOf(page).announceLevels], [null, TEXT.settings.messageDefault, "five"]);
  // The switches, and the reward mode: its walk is settingsChanged's.
  assert.equal((await act(page, "settings", { what: "announce", announce: false })).done, PAGE.announceOffDone);
  ok(await card.click("core:s:set:leveling:rewardMode", { values: ["replace"] }));
  assert.equal((await act(page, "settings", { what: "rewards", replace: true })).done, `${PAGE.replace} ${PAGE.modeWalk.replace("{rate}", String(WALK_ROLES_A_RUN))}`);
  assert.deepEqual(walkOf(page), walkOf(card), "the same walk");
  assert.deepEqual([setOf(page).rewardMode, setOf(card).rewardMode], ["replace", "replace"], "the same mode");
  // Pressed again where it already is (another tab turned it): its words, and no new walk.
  const walk = walkOf(page);
  assert.equal((await act(page, "settings", { what: "rewards", replace: true })).done, PAGE.replace);
  assert.equal(walkOf(page), walk);
  // Another form's field is never taken.
  refused(await page.pageAs("owner", "method", "leveling_settings", { what: "rewards", replace: false, xpMin: 5 }), PAGE.reload);
  // A channel of the server that changes: one read of its channels (core.checkSettingIn).
  const picked = await act(page, "settings", { what: "messages", was: await openedWith(page, "messages"), announceLevels: "five", leveling_channel: IDS.general });
  assert.equal(picked.done, PAGE.saved);
  assert.deepEqual([setOf(page).channel, settingReads(picked.run)], [IDS.general, ["listChannels"]]);
}));

test("a settings call that doesn't come from the page's pickers is checked by the method: another server's channel, a voice channel or another server's role is refused and saves nothing; the server's own saves after one read", options, () => withChannels(async () => {
  const rig = await twin();
  // rig.pageAs runs the method as a call would, without the page API's picker check.
  const messages = async (channel: string) => rig.pageAs("owner", "method", "leveling_settings", {
    what: "messages", was: await openedWith(rig, "messages"), announceLevels: "five", message: TEXT.settings.messageDefault, leveling_channel: channel,
  });
  const earning = async (fields: Record<string, unknown>) => {
    const was = await openedWith(rig, "earning");
    return rig.pageAs("owner", "method", "leveling_settings", {
      what: "earning", was, xpMin: was.xpMin, xpMax: was.xpMax, leveling_cooldown: was.cooldown, leveling_bonusRoles: was.bonusRoles,
      bonusMultiplier: was.bonusMultiplier, leveling_ignoredChannels: was.ignoredChannels, leveling_ignoredRoles: was.ignoredRoles, ...fields,
    });
  };
  const before = stateOf(rig);
  const channel = `${TEXT.settings.channel} takes a channel of this server that the bot can see (text or announcement), or none.`;
  for (const [run, words, reads] of [
    // Not listed, so read on its own: another server's (getChannel needs `channels`, which leveling hasn't: a no).
    [await messages(IDS.otherGeneral), channel, ["listChannels", "getChannel"]],
    // Listed, of a kind the setting doesn't take.
    [await messages(IDS.lounge), channel, ["listChannels"]],
    [await earning({ leveling_ignoredChannels: [IDS.spam, IDS.otherGeneral] }),
      `${TEXT.settings.ignoredChannels} takes up to 25 channels of this server that the bot can see (text or announcement).`, ["listChannels", "getChannel"]],
    [await earning({ leveling_bonusRoles: [ROLES.silver.id, "400000000000000099"] }), `${TEXT.settings.bonusRoles} takes up to 25 roles of this server.`, ["listRoles"]],
  ] as const) {
    refused(run, words);
    assert.deepEqual(settingReads(run), reads, words);
    assert.equal(stateOf(rig), before, "nothing saved");
  }
  // The server's own text channel: saved after one read of its channels.
  const saved = await messages(IDS.levels);
  assert.deepEqual([saved.outcome.ok, settingReads(saved)], [true, ["listChannels"]], saved.outcome.error);
  assert.deepEqual([setOf(rig).channel, setOf(rig).announceLevels], [IDS.levels, "five"]);
}));

test("a form from a tab opened before a /settings change saves only what was changed in it: the settings changed since keep their new values, and only a changed channel or role is asked of Discord", options, async () => {
  const rig = await twin();
  // Bo's tab opens with the defaults; then Ada changes the no-XP channels, the bonus roles and the level-up channel in /settings.
  const earning = await openedWith(rig, "earning"), messages = await openedWith(rig, "messages");
  assert.deepEqual([earning.ignoredChannels, earning.bonusRoles, "channel" in messages], [[], [], false]);
  ok(await rig.click("core:s:set:leveling:ignoredChannels", { values: [IDS.spam] }));
  ok(await rig.click("core:s:set:leveling:bonusRoles", { values: [ROLES.silver.id] }));
  ok(await rig.click("core:s:set:leveling:channel", { values: [IDS.levels] }));
  const fresh = setOf(rig);
  // Bo changes only the least XP and saves the whole form, the old values with it.
  const form = (xpMin: number) => ({ what: "earning", was: earning, xpMin, xpMax: earning.xpMax, leveling_cooldown: earning.cooldown,
    leveling_bonusRoles: earning.bonusRoles, bonusMultiplier: earning.bonusMultiplier, leveling_ignoredChannels: earning.ignoredChannels, leveling_ignoredRoles: earning.ignoredRoles });
  const saved = await act(rig, "settings", form(20));
  assert.equal(saved.done, PAGE.saved);
  assert.deepEqual(setOf(rig), { ...fresh, xpMin: 20 }, "the channels and roles Ada picked stay");
  assert.deepEqual(settingReads(saved.run), [], "an unchanged channel or role is never checked");
  // The same tab, untouched: nothing changed, though what is stored differs from it.
  const again = await act(rig, "settings", form(earning.xpMin));
  assert.equal(again.done, PAGE.unchanged);
  assert.deepEqual(setOf(rig), { ...fresh, xpMin: 20 }, "an untouched field never writes the value it opened with");
  // The level-up form opened with no channel: changing only which levels get a message keeps Ada's channel.
  assert.equal((await act(rig, "settings", { what: "messages", was: messages, announceLevels: "five", message: messages.message })).done, PAGE.saved);
  assert.deepEqual([setOf(rig).channel, setOf(rig).announceLevels], [IDS.levels, "five"]);
  // A changed role is checked as this server's: one read of the roles.
  const roles = await act(rig, "settings", { ...form(earning.xpMin), leveling_ignoredRoles: [ROLES.green.id] });
  assert.equal(roles.done, PAGE.saved);
  assert.deepEqual(settingReads(roles.run), ["listRoles"]);
  assert.deepEqual(setOf(rig).ignoredRoles, [ROLES.green.id]);
});

test("a form's call without what it opened with, or with another form's setting in it, is refused in the page's reload words; one of another shape is turned away before the bot runs; nothing changes", options, async () => {
  const rig = await twin();
  const before = stateOf(rig), earning = await openedWith(rig, "earning");
  refused(await rig.pageAs("owner", "method", "leveling_settings", { what: "earning", xpMin: 30, xpMax: 30 }), PAGE.reload);
  refused(await rig.pageAs("owner", "method", "leveling_settings", { what: "earning", was: { ...earning, announce: true }, xpMin: 30, xpMax: 30 }), PAGE.reload);
  // The switches send the one value they turn to, and nothing they opened with.
  refused(await rig.pageAs("owner", "method", "leveling_settings", { what: "rewards", was: earning, replace: true }), PAGE.reload);
  refused(await rig.pageAs("owner", "method", "leveling_settings", { what: "rewards" }), PAGE.reload);
  refused(await rig.pageAs("owner", "method", "leveling_settings", { what: "announce", was: { announce: true }, announce: false }), PAGE.reload);
  for (const was of ["15", [earning], { xpMin: "15" }, { nope: 1 }]) {
    const run = await rig.pageAs("owner", "method", "leveling_settings", { what: "earning", was, xpMin: 30, xpMax: 30 });
    assert.deepEqual([run.outcome.ok, run.outcome.reason], [false, "request"], JSON.stringify(was));
  }
  assert.equal(stateOf(rig), before);
});

// ── Words ──

test("no refusal or done words hold Discord markup, an id, or nothing", () => {
  for (const [name, words] of Object.entries(PAGE)) if (typeof words === "string" && !/\{(name|level|xp|rate|max|members|left|levels|times|every|next|role)\}/.test(words)) plainWords(words, `PAGE.${name}`);
  for (const words of [TEXT.busy, TEXT.botsNoXp, TEXT.nobodyToReset, TEXT.badLevel, TEXT.everyoneRole, TEXT.belowYours, TEXT.belowYoursOld, TEXT.roleMissing, TEXT.recheckPost]) plainWords(words, words);
  plainWords(resetWords({ count: 1, remaining: 1, taking: true }), "resetWords");
});

// ── Camel's app rules (docs/operations/camel-app-rules.md) ──

test("leveling never DMs, kicks or bans, on the cards or the page: a level-up message goes to its channel, a refused one isn't retried or sent anywhere else, and every page action and the walks they start stay in the server", options, async () => {
  const rig = await twin();
  rig.exec("insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", A,
    JSON.stringify({ xpMin: 1000, xpMax: 1000, cooldown: 0, channel: IDS.levels }));
  const levelUp = await rig.message("hi", { user: CY });
  ok(levelUp);
  assert.deepEqual(levelUp.calls.filter(call => call.method === "send").map(call => call.args[0]), [IDS.levels], "the level-up message, in its channel");
  // Discord refuses the channel: the bot notes it for /settings and stops there.
  rig.refusals.set(`send:${IDS.levels}`, "Missing Permissions (50013)");
  const refusedUp = await rig.message("again", { user: CY });
  ok(refusedUp);
  rig.refusals.delete(`send:${IDS.levels}`);
  assert.deepEqual(refusedUp.calls.filter(call => call.method === "send").map(call => call.args[0]), [IDS.levels], "tried once, in its channel only");
  assert.equal(count(rig, "core_queue"), 0, "nothing waits to try it again");
  // Every page action, then the walks they start.
  for (const [name, args] of [
    ["xp", { action: "give", target: IDS.bo, amount: 5_000 }], ["xp", { action: "take", target: IDS.bo, amount: 4_000 }], ["xp", { action: "set", target: IDS.ada, amount: 300 }],
    ["xp", { action: "reset", target: IDS.ada }], ["reward", { action: "add", level: 2, leveling_role: ROLES.helper.id }], ["reward", { action: "change", level: 3, leveling_role: ROLES.green.id }],
    ["reward", { action: "remove", level: 1 }], ["settings", { what: "rewards", replace: true }], ["settings", { what: "recheck" }], ["xp", { action: "everyone" }],
  ] as const) await act(rig, name, args);
  await finishWalk(rig);
  const reached = rig.runs.flatMap(run => run.calls).filter(call => ["dm", "kick", "ban"].includes(call.method));
  assert.deepEqual(reached, [], "no DM, kick or ban");
});
