// Leveling's dashboard reads and actions. The members' read shows what /rank and /leaderboard show anyone in the
// server, and asks Discord nothing. Staff reads need Manage Server; every action is asked fresh (rewards take Manage
// Roles too) and calls the same plain functions as the commands (admin.ts, walk.ts). config.ts keeps the words (PAGE).
import type { Ctx, Json, JsonSchema } from "camel-bots";
import { escapeMarkdown, fillTemplate, fitText, formatNumber, plural, roleMention, userMention, type ModuleUi, type PageCaller } from "../core/index.ts";
import { MAX_REWARDS, MAX_XP, PAGE, PRESS_GAP_MS, TEXT, WALK_ROLES_A_RUN, say } from "./config.ts";
import { SETTINGS, type LevelingCore } from "./settings.ts";
import { getMember, listRewards, type Reward } from "./store.ts";
import { changeXp, resetEveryone, resetWords, setLevelReward, type RewardChange } from "./admin.ts";
import { ROLE_PROBLEM, saysWait } from "./rewards.ts";
import { recheck, settingsChanged, type Walk } from "./walk.ts";
import { noPings } from "./views.ts";
import { progress } from "./xp.ts";

type Args = Record<string, unknown>;
type Key = keyof typeof SETTINGS;
const DAY = 86_400_000;
/** The most rows a board page holds, and the deepest page (25,000 rows in). */
const BOARD_ROWS = 25, BOARD_PAGES = 1_000;

/** A name as written, without control characters or bidi controls (a name inside a sentence must read as written). */
const bare = (name: string) => name.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "").trim();
/** A stored member's name for a row: their name, or "Member …1234" (the board's own) when none was kept. */
const nameOf = (id: string, name: string) => fitText(bare(name), 100) || say(TEXT.memberName, { id: id.slice(-4) });
/** A name inside done words and refusals, short enough that the sentence fits a toast's 200 characters. */
const short = (name: string) => fitText(bare(name), 32);
/** Discord's own default picture for an id (the module keeps no pictures). */
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${/^\d{15,21}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}

/** A Discord id: 15 to 21 digits, and a 64-bit number, as every Discord id is. */
function idArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

function paging(args: Args) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? Math.min(args.page as number, BOARD_PAGES) : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : BOARD_ROWS, BOARD_ROWS);
  return { limit, offset: (page - 1) * limit };
}

function search(args: Args, who: PageCaller): string {
  if (args.q === undefined) return "";
  if (typeof args.q !== "string") who.refuse(PAGE.reload);
  return args.q.trim().slice(0, 100);
}

/** "No member has", "1 member has", "340 members have". */
const membersHave = (n: number) => (n === 0 ? "No member has" : `${plural(n, TEXT.member)} ${n === 1 ? "has" : "have"}`);
/** "1 person who left keeps theirs", "12 people who left keep theirs": the reset line's end. */
const peopleLeft = (n: number) => ({ left: n === 1 ? "1 person" : `${formatNumber(n)} people`, keep: n === 1 ? "keeps" : "keep" });
/** The bar's words: "1,420 XP to level 23" (the bar itself shows 2,200 / 3,620). */
const progressLabel = (level: number, into: number, needed: number) => say(PAGE.progress, { xp: formatNumber(Math.max(0, needed - into)), next: level + 1 });
/** A board row's name: the viewer's own ends in " (you)", so they find themselves on the board. */
const rowName = (name: string, mine: boolean) => (mine ? say(PAGE.you, { name }) : name);

/** How often a message may earn: "a minute", "every 30 seconds". */
function every(ms: number): string {
  if (ms >= 3_600_000) return "an hour";
  if (ms % 60_000 === 0) return ms === 60_000 ? "a minute" : `every ${ms / 60_000} minutes`;
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds === 1 ? "a second" : `every ${formatNumber(seconds)} seconds`;
}

/** How XP is earned in this server, in a line any member may read (no channel or role is named). */
function howLine(settings: Awaited<ReturnType<LevelingCore["settings"]>>): string {
  const low = Math.min(settings.xpMin, settings.xpMax), high = Math.max(settings.xpMin, settings.xpMax);
  const xp = low === high ? formatNumber(low) : `${formatNumber(low)} to ${formatNumber(high)}`;
  const lines = [settings.cooldown > 0 ? say(PAGE.earns, { xp, every: every(settings.cooldown) }) : say(PAGE.earnsAlways, { xp })];
  if (settings.bonusRoles.length && settings.bonusMultiplier !== 1) lines.push(say(PAGE.bonus, { times: formatNumber(settings.bonusMultiplier) }));
  if (settings.ignoredChannels.length) lines.push(PAGE.ignoredChannels);
  if (settings.ignoredRoles.length) lines.push(PAGE.ignoredRoles);
  return lines.join(" ");
}

/**
 * The next reward, its role's whole name in bold (the page's markdown), so a long name reads as one role (a line wraps,
 * so it isn't cut as done words are). Escaped, so a name's own stars or underscores stay as written.
 */
const nextLine = (next: Reward) => {
  const name = noPings(escapeMarkdown(fitText(bare(next.role_name), 100)));
  return name ? say(PAGE.nextReward, { name, level: next.level }) : say(PAGE.nextRewardUnnamed, { level: next.level });
};

// ── What members read: the viewer's own card, and the board ──

/** The viewer's rank card, as /rank shows it, and the server's rewards with how many members reached each. */
async function card(who: PageCaller, ctx: Ctx, core: LevelingCore) {
  const guild = who.guild.id, me = who.user.id, settings = await core.settings(guild);
  const member = await getMember(ctx, guild, me);
  // As /rank: someone who left, or has no XP, has no rank.
  const active = Boolean(member && !member.left_at && member.xp > 0);
  const xp = active ? member!.xp : 0, { level, into, needed } = progress(xp);
  const rewards = await listRewards(ctx, guild);
  const answer: Record<string, unknown> = {
    user_id: me, name: nameOf(me, who.user.name), avatar: avatarOf(me), has_xp: active, level, xp, into, needed,
    progress_label: progressLabel(level, into, needed), how_line: howLine(settings),
  };
  if (active) {
    const [counts] = await ctx.sql.query<{ above: number; total: number }>(
      `select (select count(*) from leveling_members where guild_id = ? and left_at = 0 and xp > ?) as above,
         (select count(*) from leveling_members where guild_id = ? and left_at = 0 and xp > 0) as total`, guild, xp, guild);
    answer.rank_label = `#${formatNumber((counts?.above ?? 0) + 1)}`;
    answer.rank_line = say(PAGE.rankOf, { members: plural(counts?.total ?? 1, TEXT.member) });
  } else answer.none_line = PAGE.noXp;
  const next = rewards.find(reward => reward.level > level);
  if (next) answer.next_line = nextLine(next);
  // How many members here reached each reward's level: one pass over the server's members, by their level.
  const reached = new Map<number, number>();
  if (rewards.length) {
    const levels = await ctx.sql.query<{ level: number; n: number }>(
      "select level, count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0 and level >= ? group by level", guild, rewards[0]!.level);
    for (const reward of rewards) reached.set(reward.level, levels.filter(row => row.level >= reward.level).reduce((sum, row) => sum + row.n, 0));
    answer.rewards_line = settings.rewardMode === "replace" ? PAGE.replace : PAGE.stack;
  }
  // The role as Discord's mention (the column's markdown cell names and colours it, and cuts a long name at its edge).
  // `role_id` and `change_line` are the staff's Change window's: the role it opens on, and the reward as it is now.
  answer.rewards = rewards.map(reward => ({
    id: reward.level, level: reward.level, role: roleMention(reward.role_id), role_id: reward.role_id, reached: reached.get(reward.level) ?? 0,
    change_line: say(PAGE.changeLine, { role: roleMention(reward.role_id), members: membersHave(reached.get(reward.level) ?? 0), level: reward.level }),
    ...(active && level >= reward.level ? { tag: PAGE.reached, tone: "success" } : { tag: say(PAGE.toGo, { levels: plural(reward.level - level, "level") }), tone: "muted" }),
  }));
  return answer;
}

/** The leaderboard, as /leaderboard orders it (XP, then id), 25 a page; a search keeps each member's place on the board. */
async function top(args: Args, who: PageCaller, ctx: Ctx) {
  const guild = who.guild.id, { limit, offset } = paging(args), q = search(args, who);
  let total: number, found: Array<{ user_id: string; name: string; xp: number; place: number }> = [];
  if (!q) {
    const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0", guild);
    total = count?.n ?? 0;
    if (offset < total) {
      const rows = await ctx.sql.query<{ user_id: string; name: string; xp: number }>(
        "select user_id, name, xp from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id limit ? offset ?", guild, limit, offset);
      found = rows.map((row, index) => ({ ...row, place: offset + index + 1 }));
    }
  } else {
    const pattern = like(q);
    const [count] = await ctx.sql.query<{ n: number }>(
      "select count(*) as n from leveling_members where guild_id = ? and left_at = 0 and xp > 0 and name like ? escape '\\'", guild, pattern);
    total = count?.n ?? 0;
    if (offset < total) {
      found = await ctx.sql.query<{ user_id: string; name: string; xp: number; place: number }>(
        `select user_id, name, xp, place from (select user_id, name, xp, row_number() over (order by xp desc, user_id) as place
           from leveling_members where guild_id = ? and left_at = 0 and xp > 0) where name like ? escape '\\' order by place limit ? offset ?`, guild, pattern, limit, offset);
    }
  }
  const rewards = found.length ? await listRewards(ctx, guild) : [];
  const rows = found.map(row => {
    const { level, into, needed } = progress(row.xp), next = rewards.find(reward => reward.level > level);
    return {
      id: row.user_id, user_id: row.user_id, place: row.place, place_label: `#${formatNumber(row.place)}`, name: nameOf(row.user_id, row.name),
      row_name: rowName(nameOf(row.user_id, row.name), row.user_id === who.user.id),
      avatar: avatarOf(row.user_id), level, xp: row.xp, into, needed, progress_label: progressLabel(level, into, needed),
      ...(next ? { next_line: nextLine(next) } : {}),
    };
  });
  return { rows, total };
}

async function board(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  return choice(args.view, ["card", "top"] as const, who) === "card" ? card(who, ctx, core) : top(args, who, ctx);
}

// ── What staff read ──

/**
 * A form's settings as saved (`was`), which the form sends back as what it opened with: each key the form has, as its
 * Field's default shows it (an unset channel left out, as the Field opens empty).
 */
function openedOf(settings: Readonly<Partial<Record<Key, unknown>>>, keys: readonly Key[]): Record<string, Json> {
  return Object.fromEntries(keys.flatMap(key => (settings[key] === null || settings[key] === undefined ? [] : [[key, settings[key] as Json]])));
}

/** The settings as saved, and the last refused level-up message (post()'s problem, as /settings shows it). */
async function settingsView(who: PageCaller, core: LevelingCore) {
  const s = await core.settings(who.guild.id);
  const refused = (await core.problems(who.guild.id)).find(problem => problem.purpose === "level-up");
  const all = s as Record<Key, unknown>;
  return {
    ...(refused ? { problem_line: refused.text } : {}), ...(refused?.channel ? { problem_channel: refused.channel } : {}),
    announce: s.announce, announceLevels: s.announceLevels, message: s.message, cooldown: s.cooldown, xpMin: s.xpMin, xpMax: s.xpMax,
    ...(s.channel ? { channel: s.channel } : {}), rewardMode: s.rewardMode, bonusRoles: s.bonusRoles, bonusMultiplier: s.bonusMultiplier,
    ignoredChannels: s.ignoredChannels, ignoredRoles: s.ignoredRoles, channels_line: PAGE.channels, ...(s.announce ? {} : { announce_line: PAGE.announceOff }),
    was: { earning: openedOf(all, PARTS.earning), messages: openedOf(all, PARTS.messages) },
  };
}

async function statsView(who: PageCaller, ctx: Ctx) {
  const [row] = await ctx.sql.query<{ members: number; week: number; gone: number; resettable: number }>(
    `select coalesce(sum(left_at = 0 and xp > 0), 0) as members, coalesce(sum(left_at = 0 and xp > 0 and no_xp = 0 and last_at > ?), 0) as week,
       coalesce(sum(left_at > 0 and xp > 0), 0) as gone, coalesce(sum(xp > 0 or level > 0), 0) as resettable
     from leveling_members where guild_id = ?`, Date.now() - 7 * DAY, who.guild.id);
  const { members = 0, week = 0, gone = 0, resettable = 0 } = row ?? {};
  // From the Members with XP tile's own number, then those who left (their XP kept, and reset too).
  const reset = !resettable ? PAGE.noReset
    : gone ? say(PAGE.resetLeft, { members: membersHave(members), ...peopleLeft(gone) }) : say(PAGE.resetCount, { members: membersHave(members) });
  // The reset window's own line: who it resets, those who left included (resetEveryone zeroes every row).
  const counts = { members: plural(members, TEXT.member), left: peopleLeft(gone).left };
  const reset_who = !resettable ? PAGE.noReset : !gone ? say(PAGE.resetWhoAll, counts) : !members ? say(PAGE.resetWhoLeft, counts) : say(PAGE.resetWho, counts);
  return { members, active_week: week, left_kept: gone, reset_line: reset, reset_who, can_reset: resettable > 0 };
}

/**
 * What Rewards shows staff: whether they may change rewards (Manage Roles, asked once), the walk, Recheck. The missing
 * line only when Discord says they lack it; when the read fails (a rate limit, say), a line saying so instead.
 */
async function rewardsView(who: PageCaller, ctx: Ctx, core: LevelingCore) {
  const guild = who.guild.id, rewards = await listRewards(ctx, guild), settings = await core.settings(guild);
  // ctx.kv answers a missing key with undefined.
  const walk = await ctx.kv.get<Walk>(`leveling:walk:${guild}`) ?? null;
  const refused = walk?.phase === "walk" && await ctx.kv.get(`leveling:role-problem:${guild}`) != null;
  const asked = await who.can("manageServer", "manageRoles").then(can => (can ? "yes" as const : "no" as const), () => "failed" as const);
  const can_edit = asked === "yes", full = rewards.length >= MAX_REWARDS;
  const walk_line = !walk ? "" : walk.phase === "zero" ? PAGE.zeroing : walk.phase === "clean" ? PAGE.cleaning : refused ? PAGE.held : say(PAGE.walking, { rate: WALK_ROLES_A_RUN });
  const can_recheck = rewards.length > 0 || walk !== null;
  return {
    can_edit, full, replace: settings.rewardMode === "replace", can_recheck,
    ...(can_edit ? full ? { full_line: say(PAGE.full, { max: MAX_REWARDS }) } : {} : asked === "no" ? { missing_line: PAGE.needRoles } : { check_line: PAGE.cantCheck }),
    ...(walk_line ? { walk_line } : {}), ...(can_recheck ? { recheck_line: PAGE.recheckLine } : {}),
  };
}

/** One member, for staff: when they last earned XP, and why their messages earn more or nothing. */
async function memberView(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  const member = idArg(args.member, who), guild = who.guild.id, settings = await core.settings(guild);
  const [row] = await ctx.sql.query<{ last_at: number; roles_at: number; no_xp: number; bonus: number }>(
    "select last_at, roles_at, no_xp, bonus from leveling_members where guild_id = ? and user_id = ?", guild, member);
  if (!row) return {};
  // A no-XP member's last message moves last_at without earning (earn.ts), so it says nothing of their XP.
  const flags = (settings.ignoredRoles.length || settings.bonusRoles.length) && row.roles_at > 0;
  return {
    ...(row.last_at > 0 && !row.no_xp ? { last_at: row.last_at } : {}),
    ...(flags && row.no_xp ? { flags_line: PAGE.noXpRole } : flags && row.bonus ? { flags_line: PAGE.bonusRole } : {}),
  };
}

/** A level that would get a message next, for the viewer: the preview's level. */
function previewLevel(levels: "every" | "five" | "rewards", level: number, rewards: readonly Reward[]): number {
  if (levels === "five") return Math.floor(level / 5) * 5 + 5;
  if (levels === "rewards") return (rewards.find(reward => reward.level > level) ?? rewards[0])?.level ?? level + 1;
  return level + 1;
}

/**
 * The level-up message as the bot would post it for the viewer (earn.ts's own fill), from what the form holds now: an
 * emptied message is the default, as saving it would make it.
 */
async function previewView(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  const guild = who.guild.id, settings = await core.settings(guild);
  const levels = choice(args.announceLevels, ["every", "five", "rewards"] as const, who, settings.announceLevels);
  if (args.message !== undefined && typeof args.message !== "string") who.refuse(PAGE.reload);
  const text = typeof args.message === "string" ? args.message : args.what === "messages" ? SETTINGS.message.default : settings.message;
  const member = await getMember(ctx, guild, who.user.id);
  const level = previewLevel(levels, progress(member && !member.left_at ? member.xp : 0).level, await listRewards(ctx, guild));
  return { preview: { content: fillTemplate(text, { user: userMention(who.user.id), name: noPings(escapeMarkdown(who.user.name)), level }) } };
}

async function admin(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  switch (choice(args.view, ["settings", "stats", "rewards", "member", "preview"] as const, who)) {
    case "settings": return settingsView(who, core);
    case "stats": return statsView(who, ctx);
    case "rewards": return rewardsView(who, ctx, core);
    case "member": return memberView(args, who, ctx, core);
    case "preview": return previewView(args, who, ctx, core);
  }
}

// ── Actions ──

/**
 * The page's gap between one person's presses of a kind (core's cooldown, 3 seconds): a script looping XP changes,
 * reward changes (the reward-mode switch's too) or Check reward roles can't ask Discord for roles faster than a hand,
 * and none of them clears a refused role's mark (rewards.ts's roleRun). Taken before any Discord read;
 * a refusal undoes it (who.refuse undoes the call's writes), and every press that changed something answers with done words.
 */
async function gap(who: PageCaller, core: LevelingCore, name: "xp" | "reward" | "recheck"): Promise<void> {
  if (await core.cooldown(who.guild.id, who.user.id, name, PRESS_GAP_MS)) who.refuse(PAGE.oneAtATime);
}

/**
 * Give, take, set or reset one member's XP, or everyone's: what /xp does. The XP form sends its pick as `change` with
 * a picked `leveling_member`; a member window's and Reset everyone's buttons send `action` (and `target`, the row's).
 */
async function xp(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  if ((args.change === undefined) === (args.action === undefined)) who.refuse(PAGE.reload);
  const action = args.change !== undefined ? choice(args.change, ["give", "take", "set", "reset"] as const, who)
    : choice(args.action, ["give", "take", "set", "reset", "everyone"] as const, who);
  const guild = who.guild.id;
  if (args.amount !== undefined && typeof args.amount !== "number") who.refuse(PAGE.reload);
  await gap(who, core, "xp");
  if (action === "everyone") {
    if (args.leveling_member !== undefined || args.target !== undefined) who.refuse(PAGE.reload);
    const done = await resetEveryone(ctx, core, guild);
    if (!done) who.refuse(TEXT.nobodyToReset);
    return { done: resetWords(done) };
  }
  if (args.leveling_member !== undefined && args.target !== undefined) who.refuse(PAGE.reload);
  if (args.leveling_member === undefined && args.target === undefined) who.refuse(PAGE.pickMember);
  const member = idArg(args.leveling_member ?? args.target, who);
  // The command's member option is someone Discord resolved; here they're read, so a bot or someone gone is refused.
  let found;
  try { found = await core.member(guild, member); }
  catch (error) {
    if (!saysWait(error)) throw error;
    who.refuse(TEXT.busy);
  }
  if (!found) who.refuse(PAGE.notIn);
  if (found.bot) who.refuse(TEXT.botsNoXp);
  const result = await changeXp(ctx, core, guild, member, action, typeof args.amount === "number" ? args.amount : null, found.name || null);
  if (!result.ok) who.refuse(result.problem === "busy" ? TEXT.busy : say(TEXT.badAmount, { max: formatNumber(MAX_XP) }));
  return { done: say(PAGE.xpDone, { name: short(found.name) || PAGE.them, xp: formatNumber(result.xp), level: result.level }) };
}

/** A refused reward change in the page's words: names, never mentions. */
function rewardRefusal(result: Exclude<RewardChange, { ok: true }>): string {
  switch (result.problem) {
    case "badLevel": return TEXT.badLevel;
    case "everyoneRole": return TEXT.everyoneRole;
    case "tooManyRewards": return say(TEXT.tooManyRewards, { max: MAX_REWARDS });
    case "belowYoursOld": return TEXT.belowYoursOld;
    case "busy": return TEXT.busy;
    case "rewardTaken": return say(PAGE.rewardTaken, { name: short(result.name) || PAGE.thatRole, level: result.level });
    default: return say(TEXT[result.problem], { role: short(result.name) || PAGE.thatRole });
  }
}

/**
 * Add a reward, change a reward's role or level, or remove one: what /level-reward does, every check included. Add a
 * reward sends `action: "add"`; a row's Change sends its level and its "What to do" pick as `what` (change or remove;
 * the level and role only with change, the fields hidden otherwise). A change to another level (`new_level`) moves the
 * reward: /level-reward with no role at the old level, then /level-reward at the new one with the role, each with every
 * check it makes; a refusal of the second undoes the first (who.refuse undoes the call's writes).
 */
async function reward(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  if ((args.action === undefined) === (args.what === undefined)) who.refuse(PAGE.reload);
  const action = args.what !== undefined ? choice(args.what, ["change", "remove"] as const, who) : choice(args.action, ["add", "change", "remove"] as const, who);
  const guild = who.guild.id;
  if (typeof args.level !== "number" || !Number.isInteger(args.level)) who.refuse(PAGE.reload);
  const level = args.level;
  if (args.new_level !== undefined && (action !== "change" || typeof args.new_level !== "number" || !Number.isInteger(args.new_level))) who.refuse(PAGE.reload);
  const to = typeof args.new_level === "number" ? args.new_level : level;
  let role: string | null = null;
  if (action === "remove") {
    if (args.leveling_role !== undefined) who.refuse(PAGE.reload);
  } else {
    if (args.leveling_role === undefined) who.refuse(PAGE.pickRole);
    role = idArg(args.leveling_role, who);
  }
  await gap(who, core, "reward");
  // A row's buttons act on the reward it showed: one removed since is gone, not made again.
  if (action !== "add" && !(await listRewards(ctx, guild)).some(one => one.level === level)) who.refuse(action === "remove" ? PAGE.rewardGone : PAGE.changeGone);
  let moved = false;
  if (to !== level) {
    const cleared = await setLevelReward(ctx, core, guild, who.user.id, level, null);
    if (!cleared.ok) who.refuse(rewardRefusal(cleared));
    moved = true;
  }
  const result = await setLevelReward(ctx, core, guild, who.user.id, to, role);
  if (!result.ok) who.refuse(rewardRefusal(result));
  const walk = result.changed || moved ? ` ${say(PAGE.rewardWalk, { rate: WALK_ROLES_A_RUN })}` : "";
  const name = short(result.name) || PAGE.thatRole;
  if (moved) return { done: `${say(PAGE.rewardMoved, { name, level: formatNumber(to), from: formatNumber(level) })}${walk} ${PAGE.keepAbove}` };
  return { done: role ? `${say(PAGE.rewardSet, { level: formatNumber(level), name })}${walk} ${PAGE.keepAbove}` : `${say(PAGE.rewardCleared, { level })}${walk}` };
}

/** Each settings form, and the settings it saves. A picker's field carries the module's name (page.tsx). */
const PARTS = {
  earning: ["xpMin", "xpMax", "cooldown", "bonusRoles", "bonusMultiplier", "ignoredChannels", "ignoredRoles"],
  messages: ["announceLevels", "message", "channel"], announce: ["announce"], rewards: ["rewardMode"],
} as const satisfies Record<string, readonly Key[]>;
const FIELD: Partial<Record<Key, string>> = {
  cooldown: "leveling_cooldown", channel: "leveling_channel", bonusRoles: "leveling_bonusRoles", ignoredChannels: "leveling_ignoredChannels", ignoredRoles: "leveling_ignoredRoles",
};
const fieldOf = (key: Key) => FIELD[key] ?? key;

/** A field the form sent empty (an emptied box sends nothing): the setting's default, as an empty answer is in /settings. */
function emptyOf(key: Key): unknown {
  const setting = SETTINGS[key];
  if (setting.kind === "channel") return null;
  if (setting.kind === "roles" || setting.kind === "channels") return [];
  return setting.default;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** The setting kinds whose ids must be this server's (core.checkSettingIn). */
const PICKED: ReadonlyArray<string> = ["channel", "channels", "role", "roles"];

/**
 * What a form opened with (`was`: its part of the admin answer's `was`, which its Fields' defaults come from), or a
 * refusal in the page's reload words when it isn't an object of that form's settings only.
 */
function openedWith(value: unknown, keys: readonly Key[], who: PageCaller): Partial<Record<Key, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return who.refuse(PAGE.reload);
  if (Object.keys(value).some(name => !(keys as readonly string[]).includes(name))) who.refuse(PAGE.reload);
  return value as Partial<Record<Key, unknown>>;
}

/** A setting as the form opened with it, read as a sent value is: one it doesn't hold opened empty (emptyOf). */
function opened(core: LevelingCore, key: Key, value: unknown): unknown {
  if (value === undefined) return emptyOf(key);
  const read = core.checkSetting(key, value);
  return read.ok ? read.value : value;
}

/**
 * A settings form saved, as /settings saves: each value checked by /settings' checks (core.checkSetting), then only the
 * ones the person changed: a value that differs from what the form opened with (`was`), so a tab opened before a
 * change in /settings or another tab never puts an old value back. Of those, one that differs from what is stored now
 * is saved with core.setSetting, a channel or role first checked as this server's (core.checkSettingIn: one read of
 * the channels or roles for each such setting that changed), then the module's settingsChanged with those keys. The
 * page's pickers check their ids too, but only where this bot's page offers the method, and a bot can have the method
 * without the page (an update never adds one), so a call can name another server's channel. The switches send the
 * one value they turn to, and no `was`: Level-up messages its
 * `announce`, the reward roles one `replace` (on keeps only the highest reward role), which takes the reward changes'
 * gap. Or Check reward roles: /settings' Recheck.
 */
async function saveSettings(args: Args, who: PageCaller, ctx: Ctx, core: LevelingCore) {
  const what = choice(args.what, ["earning", "messages", "announce", "rewards", "recheck"] as const, who), guild = who.guild.id;
  if (what === "recheck") {
    if (Object.keys(args).some(name => name !== "what")) who.refuse(PAGE.reload);
    await gap(who, core, "recheck");
    await core.problem(guild, ROLE_PROBLEM, null);
    const said = await recheck(guild, ROLE_PROBLEM, ctx, core);
    return { done: said === TEXT.recheckPost ? PAGE.nothingToCheck : said };
  }
  const keys: readonly Key[] = PARTS[what], form = what !== "announce" && what !== "rewards";
  const sentAs = (key: Key) => (what === "rewards" ? "replace" : fieldOf(key));
  // Only this form's settings: another form's field is never taken.
  if (Object.keys(args).some(name => name !== "what" && !(form && name === "was") && !keys.some(key => sentAs(key) === name))) who.refuse(PAGE.reload);
  if (what === "rewards" && typeof args.replace !== "boolean") who.refuse(PAGE.reload);
  // The reward-mode switch restarts the walk as a reward change does, so it keeps the reward changes' gap.
  if (what === "rewards") await gap(who, core, "reward");
  const was = form ? openedWith(args.was, keys, who) : null;
  const now = await core.settings(guild) as Record<Key, unknown>;
  const values = new Map<Key, unknown>();
  let touched = !form;
  for (const key of keys) {
    const sent = what === "rewards" ? (args.replace ? "replace" : "stack") : args[fieldOf(key)], value = sent === undefined ? emptyOf(key) : sent;
    const shape = core.checkSetting(key, value);
    if (!shape.ok) who.refuse(shape.words);
    // Left as the form opened with it: never saved, even where the setting moved since.
    if (was && same(shape.value, opened(core, key, was[key]))) continue;
    touched = true;
    if (same(shape.value, now[key])) continue;
    // checkSettingIn: a channel or role must be this server's (one read of its channels or roles); the rest as /settings.
    if (!PICKED.includes(SETTINGS[key].kind)) {
      values.set(key, shape.value);
      continue;
    }
    const checked = await core.checkSettingIn(guild, key, shape.value);
    if (!checked.ok) who.refuse(checked.words);
    values.set(key, checked.value);
  }
  for (const [key, value] of values) await core.setSetting(guild, key, value as never);
  const changed = [...values.keys()];
  if (changed.length) await settingsChanged(guild, changed, ctx, core);
  if (what === "announce") return { done: (values.get("announce") ?? now.announce) ? PAGE.announceOn : PAGE.announceOffDone };
  if (what === "rewards") {
    const words = (values.get("rewardMode") ?? now.rewardMode) === "replace" ? PAGE.replace : PAGE.stack;
    // A new mode walks the members past a reward (settingsChanged), as /settings' does.
    return { done: changed.length && (await listRewards(ctx, guild)).length ? `${words} ${say(PAGE.modeWalk, { rate: WALK_ROLES_A_RUN })}` : words };
  }
  // Saved, or changed here and already so (another tab, /settings).
  return { done: touched ? PAGE.saved : PAGE.unchanged };
}

// Closed schemas list every field the page reads, each view's included.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const array = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const id: JsonSchema = { type: "string", maxLength: 21 }, ids: JsonSchema = { type: "array", items: id, maxItems: 25 };
const levels = oneOf("every", "five", "rewards"), modes = oneOf("stack", "replace");

const boardRow = object({
  ...fields(string, "id user_id place_label name row_name avatar progress_label next_line"), ...fields(integer, "place level xp into needed"),
}, ["id", "user_id", "place", "place_label", "name", "row_name", "avatar", "level", "xp", "into", "needed", "progress_label"]);
const rewardRow = object({ ...fields(integer, "id level reached"), ...fields(string, "role role_id change_line tag tone") });
const boardOutput = object({
  ...fields(string, "user_id name avatar rank_label rank_line progress_label next_line none_line how_line rewards_line"), has_xp: boolean,
  ...fields(integer, "level xp into needed total"), rewards: array(rewardRow), rows: array(boardRow),
}, []);

const settingsFields = {
  announce: boolean, announceLevels: levels, message: string, cooldown: integer, xpMin: integer, xpMax: integer, channel: string, rewardMode: modes,
  bonusRoles: ids, bonusMultiplier: number, ignoredChannels: ids, ignoredRoles: ids,
};
/** One form's settings as it opened with them (`was`): the keys of PARTS[form], an unset channel left out. */
const openedFields = (form: keyof typeof PARTS) => {
  const keys: readonly Key[] = PARTS[form];
  return object(Object.fromEntries(keys.map(key => [key, settingsFields[key]])), keys.filter(key => key !== "channel"));
};
const wasOutput = object({ earning: openedFields("earning"), messages: openedFields("messages") }, []);
/** What a form sends back as `was`: any one form's (the method checks it holds only that form's). */
const wasInput = object(settingsFields, []);
const adminOutput = object({
  ...settingsFields, ...fields(string, "channels_line announce_line problem_line problem_channel reset_line reset_who missing_line check_line full_line walk_line recheck_line flags_line"),
  ...fields(integer, "members active_week left_kept"), ...fields(boolean, "can_reset can_edit full can_recheck replace"), last_at: number,
  preview: object({ content: string }), was: wasOutput,
}, []);
/** A server with nothing set yet: the settings' defaults, nothing counted, nothing allowed. */
const adminEmpty = (() => {
  const defaults = {
    announce: SETTINGS.announce.default, announceLevels: SETTINGS.announceLevels.default, message: SETTINGS.message.default, cooldown: SETTINGS.cooldown.default,
    xpMin: SETTINGS.xpMin.default, xpMax: SETTINGS.xpMax.default, rewardMode: SETTINGS.rewardMode.default, bonusRoles: [], bonusMultiplier: SETTINGS.bonusMultiplier.default,
    ignoredChannels: [], ignoredRoles: [],
  } satisfies Partial<Record<Key, Json>>;
  return {
    ...defaults, members: 0, active_week: 0, left_kept: 0, can_reset: false, can_edit: false, full: false, can_recheck: false, replace: false,
    // The forms open with the defaults, and send them back as what they opened with.
    was: { earning: openedOf(defaults, PARTS.earning), messages: openedOf(defaults, PARTS.messages) },
  };
})();

const done = object({ done: string });
const manage = ["manageServer"] as const;

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    board: {
      needs: [], run: board, empty: { has_xp: false, rewards: [], rows: [], total: 0 }, output: boardOutput,
      input: object({ view: oneOf("card", "top"), page: { type: "integer", minimum: 1, maximum: BOARD_PAGES }, limit: { type: "integer", minimum: 1 }, q: { type: "string", maxLength: 100 } }, ["view"]),
    },
    admin: {
      needs: manage, run: admin, empty: adminEmpty, output: adminOutput,
      // `what`, `announceLevels`, `message` and `leveling_channel`: the level-up form's values, which its live preview reads.
      // `was`: what that form opened with, which it sends too (the preview doesn't read it).
      input: object({ view: oneOf("settings", "stats", "rewards", "member", "preview"), member: id, what: oneOf("messages"), announceLevels: levels,
        message: { type: "string", maxLength: SETTINGS.message.max }, leveling_channel: id, was: wasInput }, ["view"]),
    },
  },
  methods: {
    xp: {
      needs: manage, run: xp, output: done,
      input: object({ action: oneOf("give", "take", "set", "reset", "everyone"), change: oneOf("give", "take", "set", "reset"), leveling_member: id, target: id,
        amount: { type: "integer", minimum: 0, maximum: MAX_XP } }, []),
    },
    reward: {
      needs: ["manageServer", "manageRoles"], run: reward, output: done,
      // `action` (Add a reward sends "add"), or a row's Change: its "What to do" pick as `what`, and the level it moves to.
      input: object({ action: oneOf("add", "change", "remove"), what: oneOf("change", "remove"), level: { type: "integer", minimum: 1, maximum: 1_000 },
        new_level: { type: "integer", minimum: 1, maximum: 1_000 }, leveling_role: id }, ["level"]),
    },
    settings: {
      needs: manage, run: saveSettings, output: done,
      input: object({
        what: oneOf("earning", "messages", "announce", "rewards", "recheck"),
        xpMin: { type: "integer", minimum: SETTINGS.xpMin.min, maximum: SETTINGS.xpMin.max }, xpMax: { type: "integer", minimum: SETTINGS.xpMax.min, maximum: SETTINGS.xpMax.max },
        leveling_cooldown: { type: "integer", minimum: SETTINGS.cooldown.min, maximum: SETTINGS.cooldown.max }, leveling_bonusRoles: ids,
        bonusMultiplier: { type: "number", minimum: SETTINGS.bonusMultiplier.min, maximum: SETTINGS.bonusMultiplier.max }, leveling_ignoredChannels: ids, leveling_ignoredRoles: ids,
        announceLevels: levels, message: { type: "string", maxLength: SETTINGS.message.max }, leveling_channel: id, announce: boolean, replace: boolean,
        // What a form opened with (the admin answer's `was`): a form's call without it is refused in the page's reload words.
        was: wasInput,
      }, ["what"]),
    },
  },
};
