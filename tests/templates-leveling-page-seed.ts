// A leveling server worth looking at, for the dashboard's tests and pictures (templates/lib/leveling/page.tsx): 340
// members with XP over 14 board pages, long, foreign and empty names, a name with a bidi control, a dozen who left,
// six rewards (one with a long name), bonus and no-XP flags, and settings a real server would have. Ada (the bot's
// owner, who owns the server) is partway through level 22; Cy (a plain member) has no XP yet. `seed(rig)` writes it
// into guild A as the module keeps it, in either storage mode; guild B gets two members of its own.
import { IDS, TemplateRig } from "./template-harness.ts";
import { progress, xpForLevel, xpToNext } from "../templates/lib/leveling/xp.ts";

export const GUILD = IDS.guildA;
const DAY = 86_400_000;
/** The rewards' roles: ids the test server doesn't have, so only reads use them (the acts tests add their own). */
export const REWARDS = [
  { level: 1, role_id: "400000000000000011", role_name: "Newcomer" },
  { level: 5, role_id: "400000000000000012", role_name: "Regular" },
  { level: 10, role_id: "400000000000000013", role_name: "Active" },
  { level: 20, role_id: "400000000000000014", role_name: "Veteran" },
  { level: 35, role_id: "400000000000000015", role_name: "Keeper of the Ancient Scrolls and Very Long Role Names" },
  { level: 50, role_id: "400000000000000016", role_name: "Hall of Fame" },
] as const;
export const BOOSTER = "400000000000000017";
/** How many members are on the board (present, with XP), and how many left with theirs kept. */
export const ON_BOARD = 340, LEFT = 12;
/** Ada's XP: level 22, 2,200 of the 3,620 to level 23. */
export const ADA_XP = xpForLevel(22) + 2_200;
export const BO_XP = xpForLevel(4) + 30;
/** Names a server has: long ones, other scripts, emoji, a bidi control (U+202E), and one never kept (empty). */
export const ODD = {
  long: { id: "500000000000000001", name: "Bartholomew the Exceedingly Long-Named Night Shift Raid Leader of the Eastern Servers and Keeper of Snacks" },
  script: { id: "500000000000000002", name: "日本の友達" },
  emoji: { id: "500000000000000003", name: "✨ starlight ✨" },
  bidi: { id: "500000000000000004", name: "evil‮eman" },
  empty: { id: "500000000000000005", name: "" },
} as const;
const FIRST = ["Mika", "Rowan", "Noor", "Kai", "Jun", "Priya", "Theo", "Lena", "Sam", "Ines", "Omar", "Yuki", "Zara", "Leo", "Maya", "Finn", "Aria", "Ravi", "Sofia", "Eli"];
const LAST = ["Park", "Lin", "Okafor", "Silva", "Novak", "Haddad", "Berg", "Moreau", "Rossi", "Tanaka", "Quinn", "Kaur", "Duarte", "Weiss", "Abebe", "Costa", "Ivanova"];

export type Seeded = { guild: string; viewer: string; member: string; board: number; left: number; rewards: typeof REWARDS };

/** Member n's XP: a few near the top, most low (as a real board is), and none at 0 (they'd be off the board). */
const xpOf = (n: number) => Math.max(15, Math.round(xpForLevel(45) * Math.exp(-n / 14)) + (n * 37) % 97);

/** Guild A as months of chatting leave it, written through the module's own tables (a first message brings them up). */
export async function seed(rig: TemplateRig): Promise<Seeded> {
  const now = Date.now();
  const first = await rig.message("hi");
  if (!first.outcome.ok) throw new Error(`the first message failed: ${first.outcome.error}`);
  const other = await rig.message("hello", { guild: IDS.guildB, channel: IDS.otherGeneral, user: { id: IDS.bo, name: "Bo" } });
  if (!other.outcome.ok) throw new Error(`guild B's first message failed: ${other.outcome.error}`);
  const people: Array<{ id: string; name: string; xp: number; last_at: number; left_at: number; roles_at: number; no_xp: number; bonus: number }> = [];
  const add = (id: string, name: string, xp: number, extra: Partial<(typeof people)[number]> = {}) =>
    people.push({ id, name, xp, last_at: now - ((people.length * 7_919) % (20 * DAY)), left_at: 0, roles_at: 0, no_xp: 0, bonus: 0, ...extra });
  add(IDS.ada, "Ada", ADA_XP, { last_at: now - 3 * 60_000 });
  add(IDS.bo, "Bo", BO_XP, { last_at: now - 2 * DAY, roles_at: now - 2 * DAY, bonus: 1 });
  for (const odd of Object.values(ODD)) add(odd.id, odd.name, xpOf(people.length * 9));
  for (let n = people.length; n < ON_BOARD; n++) {
    const name = `${FIRST[n % FIRST.length]} ${LAST[(n * 7) % LAST.length]}${n >= FIRST.length * LAST.length ? ` ${n}` : ""}`;
    add(String(600000000000000000n + BigInt(n)), name, xpOf(n), n % 23 === 0 ? { roles_at: now - DAY, no_xp: 1 } : n % 9 === 0 ? { last_at: 0 } : {});
  }
  // Staff set some XP by hand (no last_at), and a dozen members left with theirs kept.
  for (let n = 0; n < LEFT; n++) add(String(700000000000000000n + BigInt(n)), `Gone ${FIRST[n]}`, xpOf(n * 20), { left_at: now - (n + 1) * DAY });
  rig.execIn(GUILD, "delete from leveling_members where guild_id = ?", GUILD);
  rig.execIn(GUILD,
    `insert into leveling_members (guild_id, user_id, name, xp, level, last_at, left_at, roles_at, no_xp, bonus)
     select ?, json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.xp'), json_extract(value, '$.level'),
       json_extract(value, '$.last_at'), json_extract(value, '$.left_at'), json_extract(value, '$.roles_at'), json_extract(value, '$.no_xp'), json_extract(value, '$.bonus')
     from json_each(?)`, GUILD, JSON.stringify(people.map(person => ({ ...person, level: progress(person.xp).level }))));
  for (const reward of REWARDS) {
    rig.execIn(GUILD, "insert into leveling_rewards (guild_id, level, role_id, role_name) values (?, ?, ?, ?)", GUILD, reward.level, reward.role_id, reward.role_name);
  }
  rig.execIn(GUILD, "insert into core_settings (guild, module, value) values (?, 'leveling', ?) on conflict (guild, module) do update set value = excluded.value", GUILD,
    JSON.stringify({ channel: IDS.levels, bonusRoles: [BOOSTER], bonusMultiplier: 2, ignoredChannels: [IDS.spam] }));
  // Guild B: Bo and one more, so a call from B finds rows of its own.
  rig.execIn(IDS.guildB, "insert into leveling_members (guild_id, user_id, name, xp, level) values (?, ?, 'Bea', ?, ?) on conflict (guild_id, user_id) do nothing",
    IDS.guildB, "800000000000000001", xpForLevel(3), 3);
  return { guild: GUILD, viewer: IDS.ada, member: IDS.cy, board: ON_BOARD, left: LEFT, rewards: REWARDS };
}

/** XP to the next level from Ada's: what her card's bar holds. */
export const ADA_BAR = { into: ADA_XP - xpForLevel(22), needed: xpToNext(22) };
