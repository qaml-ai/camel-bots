// The page reads this server's saved Roblox facts. Only a press reads Roblox or changes roles and ranks.
import type { Ctx, JsonSchema } from "camel-bots";
import { errorText, fitText, hasAnyRole, isBusy, joinList, type ModuleUi, type PageCaller } from "../core/index.ts";
import { COOLDOWN_MS, GAME_SAVE_MS, PAGE, RANKING, READBACK_HOLD, agoWords } from "./config.ts";
import { SETTINGS, type RobloxCore, type Values } from "./settings.ts";
import { getPerson, getServer, linkedTo, listBinds, parseRanks, type Person, type RankRow, type Server } from "./store.ts";
import { groupName, isRobloxBusy, keyState, liveLinkOf, rankingAllowed, rankingBlocked, type KeyState } from "./reads.ts";
import { bindText, dangerousPowers } from "./binds.ts";
import { progressOf, startEveryone } from "./everyone.ts";
import { otherHolder } from "./requirements.ts";
import { checkMember } from "./sync.ts";
import { letIn } from "./whois.ts";
import { rankTo, type RankToResult } from "./rankcard.ts";
import { gameProblem, postGame } from "./game.ts";
import { settingsChanged } from "./changed.ts";

const needs = ["manageServer"] as const;
const DAY = 86_400_000;
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean>;
type Done = { done: string };
type RankChoice = { label: string; value: number };
type PersonView = Record<string, string | number | boolean | RankChoice[]>;
type Problems = Partial<Record<"key" | "roles" | "bind" | "group" | "game" | "nick" | "log" | "rank_log", string>>;

const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
/** Without bidi controls and invisible characters (a name inside a line would turn the rest of it around, or hide). */
const bare = (text: string) => text.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
/**
 * A name or someone's words as plain page text, its own characters kept: Discord's markup (mentions, timestamps,
 * command pills, custom emoji) goes, again until none is left so its pieces can't rebuild one, and so does a pasted
 * id of 15 digits or more, glued to a word or not.
 */
function clean(text: string, max = 60): string {
  let out = bare(cleanText(text)), before: string;
  // Markup and long ids go together, again until nothing changes: an id taken out can join `<` and `@&99>` into markup.
  do {
    before = out;
    out = out.replace(/<(?:@|#|t:|\/|a?:)[^<>]*>/g, "").replace(/(?<!\d)\d{15,}(?!\d)/g, "");
  } while (out !== before);
  return fitText(out.trim(), max);
}
/** The module's own stored words (Update everyone's summary): its markdown, escapes and leading emoji go too. */
const cleanStored = (text: string, max: number) => clean(text.replace(/\\([\\`*_~|<>#@\[\]()!\-])/g, "$1").replace(/\*\*|__|~~|`|\|\|/g, "")
  .replace(/^\s*(?:\p{Extended_Pictographic}[\uFE0F\u200D\p{Emoji_Modifier}]*)+\s*/u, ""), max);

/** core.mayActOn, with the host's "This server hasn't allowed …" (a public-link server without roles) in page words. */
async function roleOrder(core: RobloxCore, guild: string, actor: string, target: string, verb: string): Promise<string | null> {
  try {
    return await core.mayActOn(guild, actor, target, verb);
  } catch (error) {
    if (errorText(error).startsWith("This server hasn't allowed ")) return PAGE.rolesNotAllowed;
    throw error;
  }
}

const cmd = (core: RobloxCore, name: string) => core.command(name);
const nameOf = (row: Person) => clean(row.dname) || (clean(row.roblox_name) ? `@${clean(row.roblox_name)}` : PAGE.member);
const held = (row: Person) => Boolean(row.flag && ["young", "group", "banned", "shared"].includes(row.flag) && !row.allowed_by);
const daysOld = (row: Person, now: number) => Math.max(0, Math.floor((now - row.account_at) / DAY));
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

async function groupWords(ctx: Ctx, guild: string, group: number): Promise<string> {
  return clean(await groupName(ctx, guild, group)) || `group ${group}`;
}

function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.reload);
  return value;
}

function memberArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback?: T): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}

function pageOf(args: Args): { limit: number; offset: number } {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? Math.min(args.page as number, 2000) : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 25, 50);
  return { limit, offset: (page - 1) * limit };
}


/**
 * The bot's own role's name, and the names of the bound roles at or above it: two Discord reads, made only while the
 * stored "role refused" problem stands. A failed read leaves the names out.
 */
async function rolesAboveBot(ctx: Ctx, guild: string): Promise<{ bot: string; above: string[] }> {
  const bot = await ctx.discord.botRole(guild).catch(() => null), roles = bot ? await ctx.discord.listRoles(guild).catch(() => null) : null;
  const bound = new Set((await listBinds(ctx, guild)).map(bind => bind.role_id));
  const above = bot && roles ? roles.filter(role => bound.has(role.id) && role.position >= bot.position).map(role => clean(role.name, 40)).filter(Boolean) : [];
  return { bot: clean(bot?.name ?? ""), above };
}

/** Up to three names, then "and N more". */
const someNames = (names: readonly string[]) => joinList(names.length > 3 ? [...names.slice(0, 3), `${names.length - 3} more`] : names);

/** Update everyone's last summary: its counts, and how long ago it finished (`everyone_done_at`, kept since this page). */
async function everyoneLast(ctx: Ctx, guild: string, text: string, now: number): Promise<string> {
  const [done] = await ctx.sql.query<{ n: number }>("select n from roblox_counters where guild_id = ? and name = 'everyone_done_at'", guild);
  const counts = cleanStored(text, 500).replace(/^Update everyone finished\.\s*/i, "");
  return clean(PAGE.everyoneLast(counts, done ? agoWords(now - done.n) : ""), 500);
}

/** What Let in anyway skips, in the words of the rule that holds them. */
async function letInLine(ctx: Ctx, core: RobloxCore, guild: string, person: Person, settings: Values, name: string, group: string, now: number): Promise<string> {
  if (person.flag === "young") {
    const from = new Date(person.account_at + settings.minAge).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: await core.timezone(guild) });
    return PAGE.letIn.young(daysOld(person, now), from);
  }
  if (person.flag === "group") return PAGE.letIn.group(group);
  if (person.flag === "banned") return PAGE.letIn.banned;
  return PAGE.letIn.shared(name, await otherName(ctx, guild, person), `@${clean(person.roblox_name)}`);
}

/** What is left of camel's 30-minute pause on rank changes, in minutes ("25 minutes"; at least one). */
const pauseLeft = (key: KeyState, now: number) => PAGE.minutes(Math.max(1, Math.ceil((key.pausedAt! + 30 * 60_000 - now) / 60_000)));

function rankingOf(key: KeyState, core: RobloxCore, now: number): Row {
  const state = key.state === "badName" || key.state === "missing" ? "noKey" : key.state;
  const line = key.state === "off" ? PAGE.key.off : key.state === "othersServer" ? PAGE.key.othersServer : key.state === "noGroup" ? PAGE.key.noGroup(cmd(core, "setup"))
    : key.state === "badName" ? PAGE.key.badName : key.state === "missing" ? PAGE.key.missing(key.name!)
    : key.state === "unknown" ? PAGE.key.unknown : key.state === "paused" ? PAGE.key.paused(pauseLeft(key, now))
    : key.state === "refused" ? PAGE.key.refused(agoWords(now - key.refusedAt!))
    : key.workedAt ? PAGE.key.ready(agoWords(now - key.workedAt)) : PAGE.key.readyUnused;
  const hint = key.state === "ready" && key.workedAt ? PAGE.workedHint(agoWords(now - key.workedAt))
    : key.state === "paused" ? PAGE.pausedHint(pauseLeft(key, now)) : PAGE.rankingHint[state];
  const text = key.state === "ready" && key.workedAt ? PAGE.ranking.working : PAGE.ranking[state];
  return { state: key.state, text, hint, line: clean(line, 500),
    ...(["missing", "unknown", "refused"].includes(key.state) && key.name ? { steps_line: PAGE.key.steps(key.name, key.state === "refused") } : {}) };
}

function gameOf(server: Server, settings: Values): Row {
  const game: Row = { can_post: Boolean(server.game_universe && settings.gameChannel && !server.game_message) };
  if (!server.game_universe) return { ...game, none_line: PAGE.gameNone };
  game.name = PAGE.gameName(clean(server.game_name));
  const shown = server.game_shown.split("|");
  if (shown.length === 5) {
    const [playing, visits, favorites, peak] = [shown[0], shown[1], shown[2], shown[4]].map(Number);
    if ([playing, visits, favorites, peak].every(n => Number.isFinite(n) && n >= 0)) Object.assign(game, { playing, visits, favorites, peak, shown_line: PAGE.shown });
  }
  if (settings.gameChannel && server.game_message) Object.assign(game, { channel_id: settings.gameChannel, message_id: server.game_message });
  if (!settings.gameChannel) game.post_line = PAGE.noChannel;
  else if (!server.game_message) game.post_line = PAGE.noPost;
  return game;
}

type PageSettings = Record<string, string | number | boolean | string[]>;
function settingsOf(settings: Values, core: RobloxCore): PageSettings {
  return {
    ranking: RANKING, linked_role_used: !core.module("verification"), ...(settings.linkedRole ? { linked_role: settings.linkedRole } : {}),
    ...(settings.minAge > 0 ? { min_age: settings.minAge } : {}), must_be_in_group: settings.mustBeInGroup, one_account: settings.oneAccount,
    check_every: settings.checkEvery, take_roles: settings.takeRoles, on_unlink: settings.onUnlink,
    ...(settings.logChannel ? { log_channel: settings.logChannel } : {}), ...(settings.rankLog ? { rank_log: settings.rankLog } : {}),
    show_roblox_changes: settings.showRobloxChanges, rank_roles: settings.rankRoles, rank_from_applications: settings.rankFromApplications,
    ...(settings.game ? { game: settings.game } : {}), ...(settings.gameChannel ? { game_channel: settings.gameChannel } : {}),
  };
}

interface Overview {
  linked: number; held: number; ranked_week: number; ranking: Row; game: Row; settings: PageSettings;
  group_line: string; help_line: string; everyone_line: string; can_everyone: boolean;
  setup_line?: string; everyone_above?: string; problems?: Problems; everyone?: { done: number; total: number }; raid_line?: string; everyone_last?: string;
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<Overview> {
  const guild = who.guild.id, now = Date.now(), settings = await core.settings(guild), server = await getServer(ctx, guild);
  const [counts] = await ctx.sql.query<{ linked: number; held: number; everyone: number }>(
    `select count(case when status = 'linked' and (flag is null or flag <> 'unlinked') then 1 end) as linked,
       count(case when status = 'linked' and flag in ('young', 'group', 'banned', 'shared') and allowed_by = '' then 1 end) as held,
       count(case when status = 'linked' then 1 end) as everyone from roblox_people where guild_id = ?`, guild);
  const [ranked] = await ctx.sql.query<{ n: number }>("select count(*) as n from roblox_ranks where guild_id = ? and at >= ?", guild, now - 7 * DAY);
  const key = await keyState(ctx, guild, settings, now), problems: Problems = {};
  let roleOrder: { bot: string; above: string[] } | null = null;
  if (key.state === "refused") problems.key = PAGE.problem.keyRefused(agoWords(now - key.refusedAt!));
  if (key.state === "paused") problems.key = PAGE.problem.paused(pauseLeft(key, now));
  for (const { purpose, at } of await core.problems(guild)) {
    if (purpose === "roblox-roles") {
      roleOrder = await rolesAboveBot(ctx, guild);
      problems.roles = clean(PAGE.problem.roles(agoWords(now - at), roleOrder.bot, someNames(roleOrder.above), roleOrder.above.length > 1), 500);
    }
    else if (purpose.startsWith("roblox-bind:")) problems.bind = clean(PAGE.problem.bind(cmd(core, "setup")), 500);
    else if (purpose === "roblox-group") problems.group = clean(PAGE.problem.group(cmd(core, "setup")), 500);
    else if (purpose === "roblox-game" || purpose === "game") problems.game = PAGE.problem.game;
    else if (purpose === "roblox-nick") problems.nick = PAGE.problem.nick;
    else if (purpose === "log") problems.log = PAGE.problem.log;
    else if (purpose === "ranks") problems.rank_log = PAGE.problem.rankLog;
  }
  const running = progressOf(server.everyone), group = clean(server.group_name) || `group ${settings.group}`;
  return {
    linked: counts?.linked ?? 0, held: counts?.held ?? 0, ranked_week: ranked?.n ?? 0,
    ranking: rankingOf(key, core, now), game: gameOf(server, settings), settings: settingsOf(settings, core),
    ...(!server.setup_at ? { setup_line: clean(PAGE.notSetUp(cmd(core, "setup")), 500) } : {}),
    ...(Object.keys(problems).length ? { problems } : {}), ...(running ? { everyone: { done: running.done, total: running.total } } : {}),
    everyone_line: clean(PAGE.everyoneLine(counts?.linked ?? 0, (counts?.everyone ?? 0) - (counts?.linked ?? 0), settings.onUnlink === "take"), 500),
    ...(roleOrder?.above.length ? { everyone_above: clean(PAGE.everyoneAbove(someNames(roleOrder.above), roleOrder.above.length > 1), 500) } : {}), can_everyone: Boolean(server.setup_at && !running),
    ...(await core.raid.get(guild) ? { raid_line: PAGE.everyoneRaid } : {}),
    ...(server.everyone_last ? { everyone_last: await everyoneLast(ctx, guild, server.everyone_last, now) } : {}),
    group_line: clean(settings.group > 0 ? PAGE.groupNow(group, cmd(core, "setup")) : PAGE.noGroupNow(cmd(core, "setup")), 500),
    help_line: clean(PAGE.help(cmd(core, "setup")), 500),
  };
}

function rankOf(person: Person, settings: Values, group: string): string | undefined {
  if (settings.group <= 0) return undefined;
  if (person.main_rank >= 1) return PAGE.rank(clean(parseRanks(person)[String(settings.group)]?.[1] ?? ""), person.main_rank);
  return person.main_rank === 0 ? PAGE.notIn(group) : PAGE.notRead;
}

/** The list's Rank cell: left empty when the Status tag says they aren't in the group (the window names it). */
const rankCell = (person: Person, settings: Values, group: string) => person.main_rank === 0 ? undefined : rankOf(person, settings, group);

function memberRow(person: Person, settings: Values, group: string): Row {
  const rank = rankCell(person, settings, group);
  const status = person.flag === "unlinked" ? "kept" : held(person) ? "held" : person.flag && person.allowed_by ? "allowed"
    : person.main_rank === 0 && settings.group > 0 ? "notIn" : "linked";
  const tone = status === "kept" || status === "notIn" ? "muted" : status === "held" ? "warning" : status === "linked" ? "success" : "default";
  // A held member's tag is the reason itself, so the list answers "who is held back, and why".
  const tag = status === "held" ? PAGE.heldTag[person.flag!]! : PAGE.status[status];
  return { id: person.user_id, user_id: person.user_id, name: clean(person.dname) || PAGE.member,
    roblox_name: `@${clean(person.roblox_name)}`, ...(rank ? { rank: clean(rank, 500) } : {}), status: tag, tone,
    ...(person.checked_at > 0 ? { checked_at: person.checked_at } : {}) };
}

async function otherName(ctx: Ctx, guild: string, person: Person): Promise<string> {
  const other = await otherHolder(ctx, guild, person);
  return (other ? clean((await getPerson(ctx, guild, other))?.dname ?? "") : "") || PAGE.anotherMember;
}

/**
 * Why a linked member who isn't held back has no rank role, and what to do: not in the group, no bind for their rank,
 * the bind's role deleted, or above the bot's (the roles read live, two Discord reads, only when a bind covers it).
 * "" when their rank gives a role the bot can give.
 */
async function roleWhy(ctx: Ctx, guild: string, person: Person, settings: Values, group: string, core: RobloxCore): Promise<string> {
  if (settings.group <= 0 || person.main_rank < 0) return "";
  if (person.main_rank === 0) return PAGE.roleWhy.notIn(group);
  const rank = rankOf(person, settings, group) ?? String(person.main_rank);
  const binds = (await listBinds(ctx, guild)).filter(bind => bind.kind === "rank" && bind.group_id === settings.group && person.main_rank >= bind.min_rank && person.main_rank <= bind.max_rank);
  if (!binds.length) return PAGE.roleWhy.none(rank, cmd(core, "setup"));
  const bot = await ctx.discord.botRole(guild).catch(() => null), roles = await ctx.discord.listRoles(guild).catch(() => null);
  if (!roles) return "";
  const role = roles.find(found => found.id === binds[0]!.role_id);
  if (!role) return PAGE.roleWhy.deleted(rank, cmd(core, "setup"));
  return bot && role.position >= bot.position ? PAGE.roleWhy.above(clean(role.name, 40), clean(bot.name)) : "";
}

/** These stored ranks only hide choices. The press asks Roblox and canRank again before setting one. */
async function knownRanks(ctx: Ctx, guild: string, group: number, current: number, ceiling: number): Promise<{ choices: RankChoice[]; first?: number }> {
  const rows = await ctx.sql.query<{ rank: number; name: string }>(
    `select rank, max(name) as name from (
       select main_rank as rank, json_extract(ranks, ?) as name from roblox_people where guild_id = ? and status = 'linked'
       union all select to_rank as rank, to_name as name from roblox_ranks where guild_id = ? and group_id = ?
       union all select from_rank as rank, from_name as name from roblox_ranks where guild_id = ? and group_id = ?
     ) where rank between 1 and 254 and rank <> ? and rank < ? group by rank order by abs(rank - ?), rank desc limit 25`,
    `$."${group}"[1]`, guild, guild, group, guild, group, current, ceiling, current);
  // The 25 nearest their rank, shown as the group's ladder (highest first); the pick opens on the nearest rank above
  // theirs (else the nearest below), so a pick left as it opens is one step, never the top.
  const choices = [...rows].sort((a, b) => b.rank - a.rank).map(row => ({ label: PAGE.rank(clean(row.name ?? ""), row.rank), value: row.rank }));
  const first = rows.find(row => row.rank > current)?.rank ?? rows[0]?.rank;
  return { choices, ...(first !== undefined ? { first } : {}) };
}

async function personDetail(person: Person, who: PageCaller, ctx: Ctx, core: RobloxCore, settings: Values, group: string): Promise<PersonView> {
  const guild = who.guild.id, viewer = who.user.id, member = person.user_id, now = Date.now(), name = nameOf(person);
  const rank = rankOf(person, settings, group) ?? PAGE.notRead, missing: string[] = [];
  const updateNo = member === viewer ? null : await roleOrder(core, guild, viewer, member, "update");
  const letInNo = held(person) ? await roleOrder(core, guild, viewer, member, "let in") : null;
  if (updateNo) missing.push(updateNo);
  if (letInNo && letInNo !== updateNo) missing.push(letInNo);
  const detail: PersonView = {
    account: PAGE.account(clean(person.display_name), clean(person.roblox_name)), rank_line: clean(rank, 500),
    can_update: updateNo === null, can_let_in: held(person) && letInNo === null, can_rank: false,
    ...((person.account_linked_at || person.linked_at) > 0 ? { linked_at: person.account_linked_at || person.linked_at } : {}),
    ...(person.checked_at > 0 ? { checked_at: person.checked_at } : {}), ...(person.account_at > 0 ? { made_at: person.account_at } : {}),
  };
  if (person.flag === "unlinked") detail.why_line = PAGE.why.unlinked;
  else if (held(person)) {
    if (person.flag === "young") {
      const from = new Date(person.account_at + settings.minAge).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: await core.timezone(guild) });
      detail.why_line = clean(PAGE.why.young(daysOld(person, now), Math.round(settings.minAge / DAY), from), 500);
    } else if (person.flag === "group") detail.why_line = clean(PAGE.why.group(group), 500);
    else if (person.flag === "banned") detail.why_line = PAGE.why.banned;
    else detail.why_line = clean(PAGE.why.shared(await otherName(ctx, guild, person)), 500);
    detail.let_in_line = clean(await letInLine(ctx, core, guild, person, settings, name, group, now), 500);
  }
  if (person.flag && person.flag !== "unlinked" && person.allowed_by) {
    const staff = clean((await getPerson(ctx, guild, person.allowed_by))?.dname ?? "") || PAGE.aStaffMember;
    detail.allowed_line = clean(PAGE.allowed(PAGE.rule[person.flag], staff), 500);
  }
  // Someone who unlinked has no account to rank (the press refuses them too). With no key (or a Key name a secret
  // can't have) Change rank is missing, and says so; ranking off or no group the page says elsewhere.
  const keyNow = RANKING && !rankingAllowed(ctx, guild) ? "othersServer" : RANKING && settings.group > 0 ? (await keyState(ctx, guild, settings, now)).state : "off";
  if (person.flag !== "unlinked" && keyNow === "othersServer") missing.push(PAGE.cantRank.othersServer);
  if (person.flag !== "unlinked" && (keyNow === "missing" || keyNow === "badName")) missing.push(PAGE.refuse.noKey);
  if (person.flag !== "unlinked" && keyNow === "refused") missing.push(PAGE.cantRankKey.refused);
  if (person.flag !== "unlinked" && keyNow === "paused") missing.push(PAGE.cantRankKey.paused(pauseLeft(await keyState(ctx, guild, settings, now), now)));
  if (person.flag !== "unlinked" && !["othersServer", "off", "noGroup", "badName", "missing", "refused", "paused"].includes(keyNow)) {
    const roles = (await core.member(guild, viewer))?.roles ?? [];
    let reason = "";
    if (!(await core.isStaff(guild, viewer, roles)) && !hasAnyRole(roles, settings.rankRoles)) reason = PAGE.cantRank.staff;
    else if (member === viewer) reason = PAGE.cantRank.own;
    else if (person.main_rank < 0) reason = PAGE.cantRank.notRead;
    else if (person.main_rank === 0) reason = PAGE.cantRank.notIn(name, group);
    else if (person.main_rank >= 255) reason = PAGE.cantRank.owner;
    else {
      // The viewer's own stored row: not linked here, not in the group, or not above them hides Change rank (the press
      // reads all of it from Roblox again); their stored rank otherwise only bounds the choices, and is said when known.
      const mine = await getPerson(ctx, guild, viewer), known = mine?.status === "linked" && mine.main_rank >= 1 && mine.main_rank < 255 ? mine : null;
      const viewerNo = !mine || mine.status !== "linked" || mine.flag === "unlinked" ? PAGE.refuse.linkFirst(cmd(core, "verify"))
        : mine.main_rank === 0 ? PAGE.refuse.youNotIn(group)
        : known && known.main_rank <= person.main_rank ? PAGE.refuse.below(clean(parseRanks(known)[String(settings.group)]?.[1] ?? ""), known.main_rank) : "";
      const { choices, first } = await knownRanks(ctx, guild, settings.group, person.main_rank, known ? known.main_rank : 255);
      const yours = known ? ` ${PAGE.yourRank(rankOf(known, settings, group) ?? "")}` : "";
      // The rank is the Roblox account's: another member here on the same account changes with it.
      const other = (await linkedTo(ctx, guild, person.roblox_id)).find(holder => holder.user_id !== member);
      const sharer = other ? clean((await getPerson(ctx, guild, other.user_id))?.dname ?? "") || PAGE.anotherMember : "";
      const shared = sharer ? ` ${PAGE.sharedRank(sharer, `@${clean(person.roblox_name)}`)}` : "";
      if (viewerNo) reason = viewerNo;
      else if (!choices.length) reason = PAGE.cantRank.noRanks;
      else Object.assign(detail, { can_rank: true, rank_now: person.main_rank, rank_choices: choices, ...(first !== undefined ? { rank_default: first } : {}),
        rank_now_line: clean(`${PAGE.rankNow(name, rank)}${yours}${shared}`, 500) });
    }
    if (reason) missing.push(reason);
  }
  const why = person.flag === null || person.allowed_by ? await roleWhy(ctx, guild, person, settings, group, core) : "";
  if (why) detail.role_line = clean(why, 500);
  if (missing.length) detail.missing_line = clean(missing.join(" "), 500);
  // What the window showed, sent back at the press: the hold Let in anyway skips, the account and rank Change rank changes.
  if (held(person)) detail.hold = person.flag!;
  if (person.roblox_id > 0) detail.roblox = person.roblox_id;
  return detail;
}

async function members(args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<{ rows: Row[]; total: number; person?: PersonView }> {
  const guild = who.guild.id, settings = await core.settings(guild), group = await groupWords(ctx, guild, settings.group);
  if (args.member !== undefined) {
    const person = await getPerson(ctx, guild, memberArg(args.member, who));
    if (!person || person.status !== "linked") who.refuse(PAGE.notFound);
    return { rows: [], total: 0, person: await personDetail(person, who, ctx, core, settings, group) };
  }
  const show = choice(args.show, ["all", "held", "allowed", "notin", "kept"], who, "all");
  const q = textArg(args.q, who).trim().slice(0, 100), { limit, offset } = pageOf(args);
  // The list and its count share every condition and bound value; the SQL text is fixed (draft-lint).
  const values = [guild, show, show, show, show, show, q, q, /^\d+$/.test(q) ? q : -1, like(q), like(q), like(q)];
  const [count] = await ctx.sql.query<{ n: number }>(
    `select count(*) as n from roblox_people where guild_id = ? and status = 'linked'
       and (? = 'all' or (? = 'held' and flag in ('young', 'group', 'banned', 'shared') and allowed_by = '')
         or (? = 'allowed' and flag is not null and flag <> 'unlinked' and allowed_by <> '') or (? = 'notin' and main_rank = 0) or (? = 'kept' and flag = 'unlinked'))
       and (? = '' or user_id = ? or roblox_id = ? or roblox_name like ? escape '\\' collate nocase or display_name like ? escape '\\' collate nocase or dname like ? escape '\\' collate nocase)`, ...values);
  const rows = await ctx.sql.query<Person>(
    `select * from roblox_people where guild_id = ? and status = 'linked'
       and (? = 'all' or (? = 'held' and flag in ('young', 'group', 'banned', 'shared') and allowed_by = '')
         or (? = 'allowed' and flag is not null and flag <> 'unlinked' and allowed_by <> '') or (? = 'notin' and main_rank = 0) or (? = 'kept' and flag = 'unlinked'))
       and (? = '' or user_id = ? or roblox_id = ? or roblox_name like ? escape '\\' collate nocase or display_name like ? escape '\\' collate nocase or dname like ? escape '\\' collate nocase)
     order by case when flag in ('young', 'group', 'banned', 'shared') and allowed_by = '' then 0 else 1 end, linked_at desc, user_id limit ? offset ?`, ...values, limit, offset);
  return { rows: rows.map(row => memberRow(row, settings, group)), total: count?.n ?? 0 };
}

interface BindsView {
  rows: Row[]; about_line: string; empty_line?: string; problems?: { below?: string; deleted?: string; unread?: string };
  linked_role?: string; unbound?: Row[]; unbound_more?: string;
}

async function binds(_args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<BindsView> {
  const guild = who.guild.id, settings = await core.settings(guild), binds = await listBinds(ctx, guild);
  const roles = await ctx.discord.listRoles(guild).catch(() => null), bot = await ctx.discord.botRole(guild).catch(() => null);
  const histogram = await ctx.sql.query<{ group_id: string; rank: number; name: string; n: number }>(
    `select key as group_id, json_extract(value, '$[0]') as rank, max(json_extract(value, '$[1]')) as name, count(*) as n
     from roblox_people, json_each(roblox_people.ranks) where guild_id = ? and status = 'linked' and (flag is null or allowed_by <> '') group by 1, 2`, guild);
  const [linked] = await ctx.sql.query<{ n: number }>("select count(*) as n from roblox_people where guild_id = ? and status = 'linked' and (flag is null or allowed_by <> '')", guild);
  let below = 0, deleted = 0;
  const botName = clean(bot?.name ?? ""), above: string[] = [];
  const rows = binds.map((bind): Row => {
    const members = bind.kind === "linked" ? linked?.n ?? 0 : histogram.filter(row => Number(row.group_id) === bind.group_id &&
      (bind.kind === "guest" ? row.rank === 0 : row.rank >= 1 && (bind.kind === "group" || row.rank >= bind.min_rank && row.rank <= bind.max_rank)))
      .reduce((n, row) => n + row.n, 0);
    // One rank of the server's group says its name, as the Members list does; ranges and the rest as setup says them.
    const named = bind.kind === "rank" && bind.min_rank === bind.max_rank && bind.group_id === settings.group
      ? histogram.find(row => Number(row.group_id) === bind.group_id && row.rank === bind.min_rank && row.name) : undefined;
    const what = bind.kind === "linked" ? PAGE.linkedRow : named ? PAGE.rank(clean(named.name), bind.min_rank) : bindText({ ...bind, group_name: clean(bind.group_name) }, settings.group);
    const row: Row = { id: bind.id, what: clean(what, 120), role_id: bind.role_id, members };
    const role = roles?.find(role => role.id === bind.role_id), powers = dangerousPowers(role);
    if (roles && !role) { deleted++; Object.assign(row, { problem: PAGE.roleTag.deleted, tone: "danger" }); }
    else if (role && bot && role.position >= bot.position) {
      below++;
      above.push(clean(role.name, 40));
      Object.assign(row, { problem: PAGE.roleTag.above, tone: "warning" });
    }
    else if (powers.length) Object.assign(row, { problem: PAGE.gives(joinList(powers)), tone: "warning" });
    return row;
  });
  // A check stored "a role was refused", and the live read finds every bound role below the bot now: the roles were moved.
  const fixed = Boolean(roles && bot && !below && (await core.problems(guild)).some(problem => problem.purpose === "roblox-roles"));
  const unbound = settings.group > 0 ? histogram.filter(row => Number(row.group_id) === settings.group && row.rank >= 1 && row.rank <= 254 &&
    !binds.some(bind => bind.kind === "rank" && bind.group_id === settings.group && row.rank >= bind.min_rank && row.rank <= bind.max_rank))
    .sort((a, b) => b.rank - a.rank) : [];
  return {
    rows, about_line: clean(PAGE.bindsAbout(cmd(core, "setup")), 500), ...(!binds.length ? { empty_line: clean(PAGE.noBinds(cmd(core, "setup")), 500) } : {}),
    ...((below || deleted || !roles || fixed) ? { problems: {
      ...(below ? { below: clean(PAGE.belowBot(botName, joinList([...new Set(above)].slice(0, 5))), 500) } : {}), ...(deleted ? { deleted: clean(PAGE.deletedRoles(deleted, cmd(core, "setup")), 500) } : {}),
      ...(fixed ? { fixed: clean(PAGE.fixedNow(botName), 500) } : {}),
      ...(!roles ? { unread: PAGE.rolesUnread } : {}),
    } } : {}),
    ...(!core.module("verification") && settings.linkedRole ? { linked_role: settings.linkedRole } : {}),
    ...(unbound.length ? { unbound: unbound.slice(0, 30).map(row => ({ id: row.rank, rank: PAGE.rank(clean(row.name ?? ""), row.rank), members: row.n })) } : {}),
    ...(unbound.length > 30 ? { unbound_more: PAGE.unboundMore(unbound.length - 30) } : {}),
  };
}

async function ranks(args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<{ rows: Row[]; total: number }> {
  const guild = who.guild.id, settings = await core.settings(guild), { limit, offset } = pageOf(args);
  const show = choice(args.show, ["all", "up", "down", "staff", "apps", "roblox"], who, "all"), q = textArg(args.q, who).trim().slice(0, 100);
  // The list and its count share every condition and bound value; the SQL text is fixed (draft-lint).
  const values = [guild, show, show, show, show, show, show, q, like(q), q, /^\d+$/.test(q) ? q : -1, guild, like(q), like(q), like(q), guild, like(q), like(q), like(q)];
  const [count] = await ctx.sql.query<{ n: number }>(
    `select count(*) as n from roblox_ranks r where r.guild_id = ?
       and (? = 'all' or (? = 'up' and r.to_rank > r.from_rank) or (? = 'down' and r.to_rank < r.from_rank)
         or (? = 'staff' and r.by <> '' and r.by not glob '*[^0-9]*') or (? = 'apps' and r.by like 'applications:%') or (? = 'roblox' and r.by = ''))
       and (? = '' or r.reason like ? escape '\\' collate nocase or r.user_id = ? or r.roblox_id = ?
         or r.user_id in (select user_id from roblox_people where guild_id = ? and (dname like ? escape '\\' collate nocase or roblox_name like ? escape '\\' collate nocase or display_name like ? escape '\\' collate nocase))
         or r.roblox_id in (select roblox_id from roblox_people where guild_id = ? and (dname like ? escape '\\' collate nocase or roblox_name like ? escape '\\' collate nocase or display_name like ? escape '\\' collate nocase)))`, ...values);
  // An account can have several holders. Pick one for a log without a Discord id, so a change stays one row.
  const found = await ctx.sql.query<RankRow & { dname: string | null; roblox_name: string | null }>(
    `select r.*, p.dname, p.roblox_name from roblox_ranks r left join roblox_people p on p.guild_id = ? and p.user_id =
      case when r.user_id <> '' then r.user_id else (select user_id from roblox_people where guild_id = ? and roblox_id = r.roblox_id order by user_id limit 1) end
     where r.guild_id = ?
       and (? = 'all' or (? = 'up' and r.to_rank > r.from_rank) or (? = 'down' and r.to_rank < r.from_rank)
         or (? = 'staff' and r.by <> '' and r.by not glob '*[^0-9]*') or (? = 'apps' and r.by like 'applications:%') or (? = 'roblox' and r.by = ''))
       and (? = '' or r.reason like ? escape '\\' collate nocase or r.user_id = ? or r.roblox_id = ?
         or r.user_id in (select user_id from roblox_people where guild_id = ? and (dname like ? escape '\\' collate nocase or roblox_name like ? escape '\\' collate nocase or display_name like ? escape '\\' collate nocase))
         or r.roblox_id in (select roblox_id from roblox_people where guild_id = ? and (dname like ? escape '\\' collate nocase or roblox_name like ? escape '\\' collate nocase or display_name like ? escape '\\' collate nocase)))
     order by r.n desc limit ? offset ?`, guild, guild, ...values, limit, offset);
  const staff = await ctx.sql.query<{ user_id: string; dname: string }>(
    "select user_id, dname from roblox_people where guild_id = ? and user_id in (select value from json_each(?))",
    guild, JSON.stringify([...new Set(found.map(row => row.by).filter(by => /^\d+$/.test(by)))]));
  const binds = await listBinds(ctx, guild);
  const rows = found.map((row): Row => {
    const discord = clean(row.dname ?? ""), roblox = clean(row.roblox_name ?? ""), up = row.to_rank > row.from_rank;
    const application = /^applications:(\d+)$/.exec(row.by);
    const by = /^\d+$/.test(row.by) ? PAGE.byStaff(clean(staff.find(person => person.user_id === row.by)?.dname ?? "") || PAGE.aStaffMember)
      : application ? PAGE.byApp(application[1]) : !row.by ? PAGE.byRoblox : PAGE.byBot;
    const group = clean(binds.find(bind => bind.group_id === row.group_id && clean(bind.group_name))?.group_name ?? "");
    return { id: row.n, name: discord || (roblox ? `@${roblox}` : PAGE.notHere),
      ...(discord && roblox ? { roblox_name: `@${roblox}` } : !discord && !roblox ? { roblox_name: PAGE.robloxAccount(row.roblox_id) } : {}), tag: up ? PAGE.up : PAGE.down, tone: up ? "success" : "warning",
      change: PAGE.change(clean(row.from_name) || "Guest", clean(row.to_name) || "Guest"), by: clean(by, 500), at: row.at,
      ...(row.group_id !== settings.group ? { group: group ? clean(PAGE.inGroup(group), 500) : PAGE.previousGroup } : {}), ...(row.reason ? { reason: clean(row.reason, 300) } : {}) };
  });
  return { rows, total: count?.n ?? 0 };
}

async function update(args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<Done> {
  const guild = who.guild.id, member = memberArg(args.member, who), person = await getPerson(ctx, guild, member);
  if (!person || person.status === "left") who.refuse(PAGE.notFound);
  const name = nameOf(person);
  if (await core.cooldown(guild, who.user.id, "page-update", COOLDOWN_MS) > 0) who.refuse(PAGE.cooldown);
  if (member !== who.user.id) {
    const refused = await roleOrder(core, guild, who.user.id, member, "update");
    if (refused) who.refuse(clean(refused, 200));
  }
  const checked = await checkMember(ctx, core, guild, member, "staff");
  if (checked.kind === "busy") who.refuse(PAGE.busy);
  if (checked.kind === "left") return { done: PAGE.left(name) };
  if (checked.kind === "none" || checked.kind === "unlinked" && !checked.taken.length) return { done: PAGE.hasntLinked(name) };
  if (checked.kind === "gated") return { done: PAGE.updatedGated(name) };
  if (checked.kind === "held" && checked.person?.flag) {
    const settings = await core.settings(guild), row = checked.person;
    const why = row.flag === "young" ? PAGE.staffWhy.young(daysOld(row, Date.now()), Math.round(settings.minAge / DAY))
      : row.flag === "group" ? PAGE.staffWhy.group(await groupWords(ctx, guild, settings.group))
      : row.flag === "banned" ? PAGE.staffWhy.banned : PAGE.staffWhy.shared(await otherName(ctx, guild, row));
    return { done: clean(PAGE.updatedHeld(name, why), 500) };
  }
  if (!checked.given.length && !checked.taken.length && !checked.refused.length && !checked.nick) return { done: PAGE.nothingFor(name) };
  const roles = checked.given.length || checked.taken.length || checked.refused.length ? await ctx.discord.listRoles(guild).catch(() => null) : null;
  const names = (ids: string[]) => joinList(ids.map(id => clean(roles?.find(role => role.id === id)?.name ?? "") || "a role"));
  const changes = [checked.given.length ? PAGE.theyGot(names(checked.given)) : "", checked.taken.length ? PAGE.wasTaken(names(checked.taken), checked.taken.length > 1) : "",
    checked.refused.length ? PAGE.updatedRefused(names(checked.refused), checked.refused.length > 1) : "", checked.nick ? PAGE.theirNick(clean(checked.nick)) : ""].filter(Boolean).join(" ");
  return { done: clean(PAGE.updated(name, changes), 500) };
}

async function let_in(args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<Done> {
  const guild = who.guild.id, member = memberArg(args.member, who), person = await getPerson(ctx, guild, member);
  if (!person || person.status !== "linked") who.refuse(PAGE.notFound);
  const name = nameOf(person);
  if (!person.flag || person.flag === "unlinked") who.refuse(PAGE.notHeld(name));
  if (person.allowed_by) who.refuse(PAGE.alreadyIn(name));
  // The window sent the hold and the Roblox account it showed: a check since may have stored another account held the same way.
  if ((args.hold !== undefined && args.hold !== person.flag) || (args.roblox !== undefined && args.roblox !== person.roblox_id)) who.refuse(PAGE.changedSince);
  const refused = await roleOrder(core, guild, who.user.id, member, "let in");
  if (refused) who.refuse(clean(refused, 200));
  const checked = await letIn(ctx, core, guild, who.user.id, member);
  if (!checked) who.refuse(PAGE.notHeld(name));
  return { done: checked.kind === "busy" ? PAGE.letInBusy(name) : PAGE.letInDone(name) };
}

function rankRefusal(result: Extract<RankToResult, { ok: false }>, name: string, group: string, rank: number, core: RobloxCore): string {
  switch (result.code) {
    case "othersServer": return PAGE.refuse.othersServer;
    case "staff": return PAGE.refuse.staff;
    case "off": return PAGE.refuse.off;
    case "noKey": return PAGE.refuse.noKey;
    case "noGroup": return PAGE.refuse.noGroup(cmd(core, "setup"));
    case "groupGone": return PAGE.refuse.groupGone(cmd(core, "setup"));
    case "own": return PAGE.refuse.own;
    case "below": return result.rank ? PAGE.refuse.below(clean(result.rank.name), result.rank.rank) : PAGE.reload;
    case "linkFirst": return PAGE.refuse.linkFirst(cmd(core, "verify"));
    case "youNotIn": return PAGE.refuse.youNotIn(group);
    case "owner": return PAGE.refuse.owner;
    case "remove": return PAGE.refuse.remove;
    case "theyNotIn": return PAGE.refuse.theyNotIn(name, group);
    case "noRank": case "pick": return PAGE.refuse.noRank(rank, group);
    case "keyRefused": return PAGE.refuse.keyRefused;
    case "paused": return PAGE.refuse.paused;
    case "refused": return PAGE.refuse.refused(group);
    case "busy": return PAGE.busy;
    default: return PAGE.reload;
  }
}

async function rank(args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<Done> {
  const guild = who.guild.id, member = memberArg(args.member, who);
  if (typeof args.rank !== "number" || !Number.isInteger(args.rank) || args.rank < 1 || args.rank > 254) who.refuse(PAGE.reload);
  const reason = cleanText(textArg(args.reason, who)).trim().slice(0, 300), person = await getPerson(ctx, guild, member);
  if (!person || person.status !== "linked" || person.flag === "unlinked") who.refuse(PAGE.notFound);
  const name = nameOf(person), settings = await core.settings(guild), to = args.rank, now = Date.now();
  // A server ranking isn't allowed in: before camel's link or Roblox is read.
  if (rankingBlocked(ctx, core, guild)) who.refuse(rankingAllowed(ctx, guild) ? PAGE.reload : PAGE.refuse.othersServer);
  if (args.from !== undefined && (typeof args.from !== "number" || !Number.isInteger(args.from))) who.refuse(PAGE.reload);
  // The rank the window showed must be the one Roblox has now: an absolute rank set on an old one can be a demotion.
  // Just after the bot set it, Roblox's read can still say the old rank, and the bot's own is the one shown.
  const justSet = person.ranked_group === settings.group && person.ranked_at > now - READBACK_HOLD ? person.ranked_to : null;
  let moved = false as boolean;
  const pick = (_ranks: unknown, current: number) => {
    if (args.from !== undefined && current !== args.from && justSet !== args.from) { moved = true; return undefined; }
    return to;
  };
  // Refusals stay outside the try: only Roblox's own "busy" is caught there.
  let link: Awaited<ReturnType<typeof liveLinkOf>> = null, result: RankToResult = { ok: false, code: "unlinked", text: "" };
  try {
    link = await liveLinkOf(ctx, member);
    // The account the window showed must still be theirs, here and on camel's link, before anything is asked of Roblox.
    const stale = args.roblox !== undefined && (args.roblox !== person.roblox_id || args.roblox !== link?.roblox);
    if (link && !stale) result = await rankTo(ctx, core, guild, settings, who.user, { ...link, user: member }, pick, reason);
  } catch (error) {
    if (isRobloxBusy(error)) who.refuse(PAGE.busy);
    throw error;
  }
  if (!link) who.refuse(PAGE.notLinked(name));
  if (args.roblox !== undefined && (args.roblox !== person.roblox_id || args.roblox !== link.roblox)) who.refuse(PAGE.changedSince);
  if (moved) who.refuse(PAGE.rankChangedSince);
  // Roblox refused the key, or camel paused rank changes: the rank didn't change, and what was recorded for the
  // Ranking tile (and /settings' problem) stays, so these are done words, not a refusal that would undo them.
  if (!result.ok && result.code === "keyRefused") return { done: PAGE.rankKeyRefused };
  if (!result.ok && result.code === "paused") return { done: PAGE.rankPausedDone(pauseLeft(await keyState(ctx, guild, settings, Date.now()), Date.now())) };
  if (!result.ok) {
    const group = clean(result.group?.name ?? "") || await groupWords(ctx, guild, settings.group);
    who.refuse(clean(rankRefusal(result, name, group, to, core), 200));
  }
  if (result.changed && result.rolesLater) return { done: PAGE.rankDoneLater(name, clean(result.to.name)) };
  return { done: result.changed ? PAGE.rankDone(name, clean(result.to.name), true) : PAGE.rankSame(name, clean(result.to.name)) };
}

async function update_everyone(_args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<Done> {
  const guild = who.guild.id;
  if (!(await core.settings(guild)).ready) who.refuse(PAGE.setUpFirst(cmd(core, "setup")));
  let started: Awaited<ReturnType<typeof startEveryone>> = { ok: false, done: 0, total: 0 };
  try {
    started = await startEveryone(ctx, core, guild, who.user.id);
  } catch (error) {
    // Discord said wait while the bot looked at whether it may list members: nothing was started.
    if (isBusy(error)) who.refuse(PAGE.discordBusy);
    throw error;
  }
  if (!started.ok) who.refuse(PAGE.running(started.done, started.total));
  return { done: PAGE.everyoneStarted(started.total, Boolean(await core.raid.get(guild))) };
}

const settingKeys: Readonly<Record<string, readonly (keyof Values)[]>> = {
  linked: ["linkedRole"], roles: ["minAge", "mustBeInGroup", "oneAccount"], checks: ["checkEvery", "takeRoles", "onUnlink"],
  logs: ["logChannel", "rankLog", "showRobloxChanges"], ranking: ["rankRoles", "rankFromApplications"], game: ["game", "gameChannel"],
};

async function settings(args: Args, who: PageCaller, ctx: Ctx, core: RobloxCore): Promise<Done> {
  const action = choice(args.action, ["linked", "roles", "checks", "logs", "ranking", "game", "post_game"], who);
  const guild = who.guild.id, before = await core.settings(guild);
  if (action === "post_game") {
    const server = await getServer(ctx, guild);
    if (!server.game_universe) who.refuse(PAGE.noGame);
    if (!before.gameChannel) who.refuse(PAGE.noGameChannel);
    if (server.game_message) who.refuse(PAGE.postUp);
    await postGame(ctx, core, guild);
    if (!(await getServer(ctx, guild)).game_message) {
      who.refuse((await core.problems(guild)).some(problem => problem.purpose === "game") ? PAGE.postFailed : PAGE.gameUnread);
    }
    return { done: PAGE.gamePosted };
  }
  if (action === "linked" && core.module("verification") || action === "ranking" && !RANKING) who.refuse(PAGE.notUsed);
  // A changed Game asks Roblox for it (uncached, on camel's shared limits): one save per presser per GAME_SAVE_MS.
  if (action === "game") {
    const left = await core.cooldown(guild, who.user.id, "page-game", GAME_SAVE_MS);
    if (left > 0) who.refuse(PAGE.gameCooldown(Math.ceil(left / 1000)));
  }
  if (args.sent !== undefined && (!Array.isArray(args.sent) || !args.sent.every(name => typeof name === "string"))) who.refuse(PAGE.reload);
  const sent = (args.sent ?? []) as string[];
  const values: Array<{ key: keyof Values; value: Values[keyof Values] }> = [];
  for (const key of settingKeys[action]) {
    let value = args[`roblox_${key}`];
    if (value === undefined) {
      // A field this Form holds and left empty (listed in `sent`) is cleared; one it doesn't send stays as it is.
      if (!sent.includes(`roblox_${key}`)) continue;
      value = SETTINGS[key].kind === "channel" || SETTINGS[key].kind === "role" ? null : key === "minAge" ? 0 : key === "rankRoles" ? [] : key === "game" ? "" : undefined;
      if (value === undefined) continue;
    }
    // An empty Game clears it: settingsChanged forgets the game and stops the status post.
    if (key === "game") value = textArg(value, who).trim();
    // /settings' own checks, and a channel or role is this server's (core.checkSettingIn; ids the setting holds already
    // cost no read). camel's picker check covers only Fields the bot's pages declare, and a bot can have this method
    // without ui/roblox.tsx, so a hand-made call is checked here too. Its words are one plain sentence naming the
    // setting. Discord saying wait while it reads the server's channels or roles saves nothing.
    let check: Awaited<ReturnType<typeof core.checkSettingIn>>;
    try {
      check = await core.checkSettingIn(guild, key, value);
    } catch (error) {
      if (isBusy(error)) who.refuse(PAGE.discordBusy);
      throw error;
    }
    if (!check.ok) who.refuse(check.words.length <= 200 && !check.words.includes("<") ? clean(check.words, 200) : PAGE.badSetting(SETTINGS[key].label));
    values.push({ key, value: check.value as Values[keyof Values] });
  }
  const changed = values.filter(({ key, value }) => JSON.stringify(value) !== JSON.stringify(before[key]));
  const game = changed.find(({ key }) => key === "game");
  if (game && typeof game.value === "string" && game.value) {
    // Done words, not a refusal: the Game save's wait stays (a refusal would undo it, and made-up games could be tried
    // again at once, two uncached Roblox reads each). Nothing else was written, so nothing is saved.
    const problem = await gameProblem(ctx, game.value);
    if (problem) return { done: PAGE.gameNotSaved(problem === "erlc" ? PAGE.gameErlc : problem === "notFound" ? PAGE.gameNotFound : PAGE.busy) };
  }
  // Every value was checked first, so nothing is saved when one doesn't fit.
  for (const { key, value } of changed) await core.setSetting(guild, key, value);
  if (changed.length) await settingsChanged(guild, changed.map(({ key }) => key), ctx, core);
  return { done: PAGE.saved };
}

// Closed schemas name every path page.tsx reads. Optional facts are absent, never null.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const listOutput = (row: JsonSchema): JsonSchema => object({ rows: { type: "array", items: row }, total: integer });
const member: JsonSchema = { type: "string", minLength: 15, maxLength: 21 };
const memberInput: JsonSchema = object({ member });
const rankNumber: JsonSchema = { type: "integer", minimum: 1, maximum: 254 };
const paging: Record<string, JsonSchema> = { page: { type: "integer", minimum: 1, maximum: 2000 }, limit: integer, q: string };
const emptyList: { rows: Row[]; total: number } = { rows: [], total: 0 };
const memberOutput: JsonSchema = object({
  ...fields(string, "id user_id name roblox_name rank status tone"), checked_at: integer,
}, ["id", "user_id", "name", "roblox_name", "status", "tone"]);
const personOutput: JsonSchema = object({
  ...fields(string, "account rank_line why_line role_line allowed_line let_in_line rank_now_line missing_line"),
  hold: oneOf("young", "group", "banned", "shared"),
  ...fields(integer, "linked_at checked_at made_at rank_now rank_default roblox"), ...fields(boolean, "can_update can_let_in can_rank"),
  rank_choices: { type: "array", items: object({ label: string, value: rankNumber }) },
}, ["account", "rank_line", "can_update", "can_let_in", "can_rank"]);
const settingsOutput: JsonSchema = object({
  ...fields(boolean, "ranking linked_role_used must_be_in_group one_account take_roles show_roblox_changes rank_from_applications"),
  ...fields(string, "linked_role log_channel rank_log game game_channel"), ...fields(integer, "min_age check_every"),
  on_unlink: oneOf("take", "keep"), rank_roles: { type: "array", items: string },
}, ["ranking", "linked_role_used", "must_be_in_group", "one_account", "check_every", "take_roles", "on_unlink", "show_roblox_changes", "rank_roles", "rank_from_applications"]);
const overviewOutput: JsonSchema = object({
  ...fields(integer, "linked held ranked_week"), ...fields(string, "setup_line everyone_line everyone_above raid_line everyone_last group_line help_line"), can_everyone: boolean,
  ranking: object({ state: oneOf("off", "othersServer", "noGroup", "badName", "missing", "unknown", "paused", "refused", "ready"),
    ...fields(string, "text hint line steps_line") }, ["state", "text", "hint", "line"]),
  problems: object(fields(string, "key roles bind group game nick log rank_log"), []),
  everyone: object(fields(integer, "done total")), settings: settingsOutput,
  game: object({ can_post: boolean, ...fields(string, "none_line name shown_line channel_id message_id post_line"), ...fields(integer, "playing visits favorites peak") }, ["can_post"]),
}, ["linked", "held", "ranked_week"]);
const bindsOutput: JsonSchema = object({
  rows: { type: "array", items: object({ id: integer, members: integer, ...fields(string, "what role_id problem tone") }, ["id", "what", "role_id", "members"]) },
  ...fields(string, "about_line empty_line linked_role unbound_more"), problems: object(fields(string, "below deleted unread fixed"), []),
  unbound: { type: "array", items: object({ id: integer, rank: string, members: integer }) },
}, ["rows"]);
const rankOutput: JsonSchema = object({ id: integer, at: integer, ...fields(string, "name roblox_name tag tone change by group reason") },
  ["id", "name", "tag", "tone", "change", "by", "at"]);
const settingsInput: JsonSchema = object({
  action: oneOf("linked", "roles", "checks", "logs", "ranking", "game", "post_game"),
  ...fields(string, "roblox_linkedRole roblox_logChannel roblox_rankLog roblox_gameChannel"),
  ...fields(integer, "roblox_minAge roblox_checkEvery"),
  ...fields(boolean, "roblox_mustBeInGroup roblox_oneAccount roblox_takeRoles roblox_showRobloxChanges roblox_rankFromApplications"),
  roblox_onUnlink: oneOf("take", "keep"), roblox_rankRoles: { type: "array", items: string, maxItems: 25 }, roblox_game: { type: "string", maxLength: 120 },
  sent: { type: "array", items: { type: "string", maxLength: 40 }, maxItems: 10 },
}, ["action"]);
const method = (input: JsonSchema, run: typeof update) => ({ needs, input, output: object({ done: string }), run });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, input: object({}), output: overviewOutput, empty: { linked: 0, held: 0, ranked_week: 0 } },
    members: { needs, run: members, input: object({ ...paging, show: oneOf("all", "held", "allowed", "notin", "kept"), member }, []),
      output: object({ rows: { type: "array", items: memberOutput }, total: integer, person: personOutput }, ["rows", "total"]), empty: emptyList },
    binds: { needs, run: binds, input: object({}), output: bindsOutput, empty: { rows: [] } },
    ranks: { needs, run: ranks, input: object({ ...paging, show: oneOf("all", "up", "down", "staff", "apps", "roblox") }, []), output: listOutput(rankOutput), empty: emptyList },
  },
  methods: {
    update: method(memberInput, update), let_in: method(object({ member, hold: oneOf("young", "group", "banned", "shared"), roblox: { type: "integer", minimum: 1 } }, ["member"]), let_in),
    rank: method(object({ member, rank: rankNumber, reason: { type: "string", maxLength: 300 }, roblox: { type: "integer", minimum: 1 }, from: { type: "integer", minimum: 0, maximum: 255 } }, ["member", "rank"]), rank),
    update_everyone: method(object({}), update_everyone), settings: method(settingsInput, settings),
  },
};
