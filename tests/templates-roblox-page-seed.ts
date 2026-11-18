// Shared dashboard fixtures: a lived-in Roblox server and a large one, written as the module stores them.
// No bot code is changed. The optional Discord fixture is installed explicitly by tests, not by the seed.
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { SqlValue } from "../src/types.ts";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { TEXT } from "../templates/lib/roblox/config.ts";
import { bind, DAY, GROUP, HOUR, LOG, ok, RANKS, RANKS_IN_GROUP, ROLE, setCore, setRoblox, type FakeRoblox } from "./templates-roblox-rig.ts";

export const MODERATOR = "100000000000000011";
export const DELETED_ROLE = "400000000000000099";
export const GAME_CHANNEL = "200000000000000043", GAME_MESSAGE = "900000000000000043";
/** The Game setting as staff type it: the game's link from its Roblox page. */
export const GAME_LINK = "https://www.roblox.com/games/5678/Fort-Hood-RP";
/** A long reason, as staff write one, at the 300 characters the card keeps. */
const LONG_REASON = ("Completed basic training with top marks, led two patrols this week without a single complaint, and helped " +
  "three recruits through their first shifts. Recommended by Sgt. Rivera and Lt. Park after the weekend exercise. Keep an eye on " +
  "radio discipline, which still needs work before the next promotion board.").slice(0, 300);
export const SEED_AT = Date.now() - 2 * HOUR;
export const SEED_SETTINGS = {
  ready: true, group: GROUP, linkedRole: ROLE.linked, logChannel: LOG, rankLog: RANKS, minAge: 30 * DAY,
  mustBeInGroup: true, oneAccount: true, checkEvery: 12 * HOUR, takeRoles: true, onUnlink: "keep",
  showRobloxChanges: true, rankRoles: [], rankFromApplications: false, nickname: "none",
  game: GAME_LINK, gameChannel: GAME_CHANNEL,
};
export const ROLE_NAMES = { [ROLE.linked]: "Linked", [ROLE.recruit]: "Recruit", [ROLE.private]: "Private", [ROLE.sergeant]: "Sergeant", [ROLE.staffSergeant]: "Staff Sergeant" };
const names = ["Maple", "Sgt. Rivera", "Juniper", "Ash", "Milo", "Cedar", "Nova", "Rowan", "Pvt. Ellis", "Wren", "Kai", "Finch", "Lt. Park", "Hazel", "Orion", "Scout", "Rae", "Sage", "Ivy", "Nico", "Sunny", "Quinn", "Tess", "Avery", "Kit", "Morgan", "Remy", "Jules"];
const otherNames = ["Birch", "Cpl. Stone", "Willow", "Lake", "Otis", "Brook", "Star", "Reed", "Pvt. Lane", "Robin", "Leo", "Gull", "Lt. Bell", "Fern", "Vega", "Ranger", "Lou", "Mint", "Rose", "Theo", "Cloud", "Blair", "Maya", "Robinette", "Fox", "Drew", "Rory", "Alex"];
const discordNames = new Map<string, string>();
export const scaleMemberId = (n: number, guild: string = IDS.guildA) => String((guild === IDS.guildA ? 510000000000000000n : 520000000000000000n) + BigInt(n));
const seedId = (n: number, guild: string) => String((guild === IDS.guildA ? 310000000000000000n : 320000000000000000n) + BigInt(n));
const rankName = (rank: number) => RANKS_IN_GROUP.find(([n]) => n === rank)![1];
/** Promotions and demotions up and down the group's ladder, for the rank log. */
const LADDER: ReadonlyArray<readonly [number, number]> = [[1, 10], [10, 40], [40, 50], [50, 60], [60, 200], [200, 60], [50, 40], [10, 1]];

/** The server's text channels the seed uses (a settings save checks a channel is the server's: core.checkSettingIn). */
export const CHANNEL_NAMES: Readonly<Record<string, string>> = {
  [IDS.general]: "general", [IDS.spam]: "spam", [LOG]: "roblox-log", [RANKS]: "rank-log", [GAME_CHANNEL]: "game-status",
};

/**
 * The preview otherwise knows only Moderator and Member, and only channels the bot has used. Restore these methods
 * after each test file. `positions`: a role's place in the server's order (1 unless given), to put one above the bot's.
 * Installing again first undoes the last install, so wrappers never stack (one recording process runs every seed).
 */
export function installPageDiscord(positions: Readonly<Record<string, number>> = {}): () => void {
  installed.restore?.();
  const host = RecordingDiscordHost.prototype, listRoles = host.listRoles, fetchMember = host.fetchMember, listChannels = host.listChannels;
  host.listRoles = async function (guild) {
    const roles = await listRoles.call(this, guild);
    return [...roles, ...Object.entries(ROLE_NAMES).map(([id, name]) => ({
      id, name, color: 0, position: positions[id] ?? 1, hoist: false, mentionable: false, managed: false, permissions: [],
    }))];
  };
  host.listChannels = async function (guild) {
    const channels = await listChannels.call(this, guild);
    const known = new Set(channels.map(channel => channel.id));
    return [...channels, ...Object.entries(CHANNEL_NAMES).filter(([id]) => !known.has(id)).map(([id, name], at) => ({
      id, guild: guild ?? IDS.guildA, name, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position: channels.length + at, overwrites: [],
    }))];
  };
  host.fetchMember = async function (guild, user) {
    const member = await fetchMember.call(this, guild, user);
    return { ...member, name: discordNames.get(`${guild}:${user}`) ?? member.name };
  };
  const restore = () => {
    if (installed.restore !== restore) return;
    host.listRoles = listRoles; host.fetchMember = fetchMember; host.listChannels = listChannels; discordNames.clear();
    installed.restore = undefined;
  };
  installed.restore = restore;
  return restore;
}
/** The install in place, if any. */
const installed: { restore?: () => void } = {};

export interface SeedPerson {
  id: string; roblox: number; name: string; username: string; display: string; rank: number;
  flag: "young" | "group" | "banned" | "shared" | "unlinked" | null; allowedBy: string;
  madeAt: number; linkedAt: number; checkedAt: number;
}
export interface SeedRank {
  id: number; user: string; roblox: number; group: number; from: number; to: number; by: string; reason: string; at: number;
}
export interface RobloxSeed {
  guild: string; people: SeedPerson[]; ranks: SeedRank[];
  plain: SeedPerson; young: SeedPerson; group: SeedPerson; banned: SeedPerson; shared: SeedPerson;
  holder: SeedPerson; allowed: SeedPerson; unlinked: SeedPerson; notIn: SeedPerson; owner: SeedPerson; manager: SeedPerson;
  left: string; missing: string;
}

/** Seed both physical storage modes through queryIn/execIn; only an untouched server needs an initializing event. */
export async function seedRobloxServer(rig: TemplateRig, roblox: FakeRoblox, options: { guild?: string } = {}): Promise<RobloxSeed> {
  const guild = options.guild ?? IDS.guildA;
  if (!rig.queryIn(guild, "select name from sqlite_master where name = 'roblox_people'").length) ok(await rig.schedule("core:sweep", guild));
  setRoblox(rig, SEED_SETTINGS, guild);
  // Bo's Moderator role establishes hierarchy, but is deliberately not one of core's staff roles.
  setCore(rig, { staffRoles: [ROLE.staffSergeant], timezone: "UTC" }, guild);
  rig.roles.set(IDS.bo, new Set([MODERATOR]));
  rig.execIn(guild, `insert into roblox_servers (guild_id, setup_at, setup_by, group_name, game_universe, game_place, game_name,
    game_shown, game_message, everyone_last) values (?, ?, ?, 'Ace Military', 1204, 5678, 'Ace Military: Fort Hood RP', ?, ?, ?)`,
  guild, SEED_AT - 20 * DAY, IDS.ada, "1204|2318442|18442|2026-11-01T00:00:00Z|1530", GAME_MESSAGE, TEXT.everyoneDone(30, 4, 0, 0));
  for (const [min_rank, role_id] of [[1, ROLE.recruit], [10, ROLE.private], [50, ROLE.sergeant], [60, ROLE.staffSergeant]] as const) bind(rig, { min_rank, role_id }, guild);
  bind(rig, { kind: "linked", group_id: 0, group_name: "", role_id: ROLE.linked }, guild);
  bind(rig, { min_rank: 200, role_id: DELETED_ROLE }, guild);
  roblox.addGroup(GROUP, "Ace Military", RANKS_IN_GROUP).addGroup(777, "Allied Rangers", RANKS_IN_GROUP);
  const people: SeedPerson[] = Array.from({ length: 30 }, (_, i) => {
    const id = i === 0 ? IDS.ada : i === 1 ? IDS.bo : seedId(i, guild);
    const name = i === 0 ? "Ada" : i === 1 ? "Bo" : guild === IDS.guildA ? names[i - 2]! : `Bravo ${otherNames[i - 2]}`;
    const username = i === 0 ? "ada_rbx" : i === 1 ? "bo_rbx" : guild !== IDS.guildA ? `HarborPatrol_${i}` : i === 2 ? "RiverRunner_09" : `Fort${names[i - 2]!.replace(/[^a-z]/gi, "")}_${i}`;
    const rank = i === 0 ? 255 : i === 1 ? 50 : i === 4 || i === 10 ? 0 : [10, 1, 50, 60, 40, 200][i % 6]!;
    const flags: Partial<Record<number, SeedPerson["flag"]>> = { 3: "young", 4: "group", 5: "banned", 6: "shared", 8: "young", 9: "unlinked" };
    const flag = flags[i] ?? null;
    return { id, roblox: i === 0 ? 10 : i === 1 ? 20 : (guild === IDS.guildA ? 1000 : 2000) + i,
      name, username, display: i === 2 && guild === IDS.guildA ? "River Runner" : name.replace(/^Bravo /, ""), rank,
      flag, allowedBy: i === 8 ? IDS.ada : "", madeAt: SEED_AT - (i === 3 || i === 8 ? 5 : 400) * DAY,
      linkedAt: SEED_AT - (30 - i) * HOUR, checkedAt: SEED_AT };
  });
  people[6]!.roblox = people[7]!.roblox;
  people[6]!.username = people[7]!.username;
  people[6]!.display = people[7]!.display;
  people[6]!.rank = people[7]!.rank;
  for (const p of people) {
    discordNames.set(`${guild}:${p.id}`, p.name);
    roblox.account(p.roblox, p.username, { days: p.flag === "young" ? 5 : 400, banned: p.flag === "banned", display: p.display })
      .join(p.roblox, GROUP, p.rank).link(p.id, p.roblox);
    roblox.people.get(p.roblox)!.created = new Date(p.madeAt).toISOString();
    roblox.links.get(p.id)!.linkedAt = new Date(p.linkedAt).toISOString();
    if (p.flag === "unlinked") roblox.unlink(p.id);
    rig.execIn(guild, `insert into roblox_people (guild_id, user_id, status, roblox_id, roblox_name, display_name, via, account_at,
      ranks, main_rank, checked_at, named_at, linked_at, account_linked_at, flag, allowed_by, dname)
      values (?, ?, 'linked', ?, ?, ?, 'oauth', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    guild, p.id, p.roblox, p.username, p.display, p.madeAt, JSON.stringify({ [GROUP]: [p.rank, rankName(p.rank)] }),
    p.rank, p.checkedAt, SEED_AT, p.linkedAt, p.linkedAt, p.flag, p.allowedBy, p.name);
    if (p.id !== IDS.bo) rig.roles.set(p.id, new Set(p.flag && !p.allowedBy && p.flag !== "unlinked" ? [] :
      [ROLE.linked, ...Object.entries({ 1: ROLE.recruit, 10: ROLE.private, 50: ROLE.sergeant, 60: ROLE.staffSergeant }).filter(([rank]) => Number(rank) === p.rank).map(([, role]) => role)]));
  }
  const left = seedId(98, guild), missing = seedId(99, guild);
  const ranks: SeedRank[] = Array.from({ length: 40 }, (_, i) => {
    const p = people[2 + i % 28]!;
    return { id: i + 1, user: i === 38 ? left : i === 36 ? "" : p.id, roblox: i === 38 ? 9098 : p.roblox,
      group: i === 37 ? 777 : GROUP, from: LADDER[i % LADDER.length]![0], to: LADDER[i % LADDER.length]![1],
      by: [IDS.ada, IDS.bo, `applications:${12 + i}`, "", "training"][i % 5]!,
      reason: i === 39 ? LONG_REASON : i % 5 === 3 ? "" : `Patrol review ${i + 1}`,
      at: SEED_AT - (39 - i) * HOUR };
  });
  for (const r of ranks) rig.execIn(guild, `insert into roblox_ranks (guild_id, n, roblox_id, user_id, group_id, from_rank, from_name, to_rank, to_name, by, reason, at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, guild, r.id, r.roblox, r.user, r.group, r.from, rankName(r.from), r.to, rankName(r.to), r.by, r.reason, r.at);
  for (const [name, n] of [["rank", 40], ["bind", 6], ["everyone_done_at", SEED_AT - 2 * DAY]] as const) rig.execIn(guild, "insert into roblox_counters (guild_id, name, n) values (?, ?, ?)", guild, name, n);
  return { guild, people, ranks, plain: people[2]!, young: people[3]!, group: people[4]!, banned: people[5]!, shared: people[6]!, holder: people[7]!,
    allowed: people[8]!, unlinked: people[9]!, notIn: people[10]!, owner: people[0]!, manager: people[1]!, left, missing };
}

/** At most 500 rows per SQL statement, including large logs; no loop of single-row writes. */
function insertMany(rig: TemplateRig, guild: string, table: string, columns: string[], rows: SqlValue[][]): void {
  for (let start = 0; start < rows.length; start += 500) {
    const chunk = rows.slice(start, start + 500);
    rig.execIn(guild, `insert into ${table} (${columns.join(",")}) values ${chunk.map(() => `(${columns.map(() => "?").join(",")})`).join(",")}`, ...chunk.flat());
  }
}

export function bigServer(rig: TemplateRig, guild: string, sizes: { people: number; ranks: number; binds: number }): void {
  setRoblox(rig, SEED_SETTINGS, guild);
  setCore(rig, { staffRoles: [ROLE.staffSergeant], timezone: "UTC" }, guild);
  rig.execIn(guild, "insert into roblox_servers (guild_id, setup_at, group_name) values (?, ?, 'Ace Military')", guild, SEED_AT);
  const people: SqlValue[][] = [];
  for (let i = 0; i < sizes.people; i++) {
    const rank = [1, 10, 40, 50, 60, 200, 0][i % 7]!;
    const flag = i % 17 === 0 ? "young" : i % 19 === 0 ? "unlinked" : null;
    people.push([guild, scaleMemberId(i, guild), 10000 + i, `RiverRunner_${i}`, `River ${i}`, `Maple ${String(i).padStart(5, "0")}${i % 23 === 0 ? " 50%_off" : ""}`,
      rank, JSON.stringify(Object.fromEntries([GROUP, 777, 888].map(group => [group, [rank, rankName(rank)]]))), flag, i % 34 === 0 ? IDS.ada : "",
      SEED_AT - i * 1000, SEED_AT, SEED_AT - 400 * DAY]);
  }
  insertMany(rig, guild, "roblox_people", ["guild_id", "user_id", "roblox_id", "roblox_name", "display_name", "dname", "main_rank", "ranks", "flag", "allowed_by", "linked_at", "checked_at", "account_at"], people);
  rig.execIn(guild, "update roblox_people set status = 'linked' where guild_id = ?", guild);
  const ranks: SqlValue[][] = [];
  for (let i = 1; i <= sizes.ranks; i++) ranks.push([guild, i, 10000 + i % sizes.people, scaleMemberId(i % sizes.people, guild), [GROUP, 777, 888][i % 3]!,
    i % 2 ? 10 : 50, i % 2 ? "Private" : "Sergeant", i % 2 ? 50 : 10, i % 2 ? "Sergeant" : "Private",
    [IDS.ada, IDS.bo, "applications:12", "", "training"][i % 5]!, i > sizes.ranks - 50 ? '"\\'.repeat(150) : `Patrol review ${i}`, SEED_AT - (sizes.ranks - i) * 60_000]);
  insertMany(rig, guild, "roblox_ranks", ["guild_id", "n", "roblox_id", "user_id", "group_id", "from_rank", "from_name", "to_rank", "to_name", "by", "reason", "at"], ranks);
  const binds: SqlValue[][] = [];
  for (let i = 1; i <= sizes.binds; i++) binds.push([guild, i, "rank", [GROUP, 777, 888][i % 3]!, ["Ace Military", "Allied Rangers", "Air Wing"][i % 3]!, i, i, Object.values(ROLE)[i % 5]!]);
  insertMany(rig, guild, "roblox_binds", ["guild_id", "id", "kind", "group_id", "group_name", "min_rank", "max_rank", "role_id"], binds);
}
