// Leveling's recorded page (tests/page-replay.ts): the dashboard tests' server (tests/templates-leveling-page-seed.ts),
// months of chatting in guild A: 340 members with XP over 14 board pages (long, foreign and emoji names, one never
// kept), a dozen who left, six role rewards (one with a long name), a bonus role and a no-XP channel. Ada, the owner who
// looks, is partway through level 22.
// The test server calls everyone "user <id>" and has none of the rewards' roles, so this seed gives it the members,
// roles and channels a real one has (fetchMember, listRoles), which the presses' checks and done words read.
import type { ReplaySeed } from "../page-replay.ts";
import { RecordingDiscordHost } from "../../src/app/preview.ts";
import type { GuildRole } from "../../src/types.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { BOOSTER, GUILD, REWARDS, seed as seedServer } from "../templates-leveling-page-seed.ts";

const COLORS = [0x95a5a6, 0x3498db, 0x2ecc71, 0xe67e22, 0x9b59b6, 0xf1c40f];
/** Roles the server has beside the rewards': the booster role, and two the presses make rewards of. */
const NIGHT_OWL = "400000000000000018", CHATTERBOX = "400000000000000019";
const ROLES: Array<{ id: string; name: string; color: number }> = [
  ...REWARDS.map((reward, i) => ({ id: reward.role_id, name: reward.role_name, color: COLORS[i]! })),
  { id: BOOSTER, name: "Server Booster", color: 0xf47fff },
  { id: NIGHT_OWL, name: "Night Owl", color: 0x34495e },
  { id: CHATTERBOX, name: "Chatterbox", color: 0x1abc9c },
];
const CHANNELS: Record<string, string> = { [IDS.general]: "general", [IDS.levels]: "level-ups", [IDS.spam]: "bot-spam" };

const names = new Map<string, string>();
/**
 * The test server as this seed has it, for this rig's recording only: its members' names, and the rewards' roles below
 * the bot's. Put back when the rig closes, so a seed recorded after it in the same run reads its own server.
 */
function serverOf(rig: TemplateRig) {
  const host = RecordingDiscordHost.prototype;
  const { fetchMember, listRoles, listChannels } = host;
  const close = rig.close.bind(rig);
  rig.close = () => {
    Object.assign(host, { fetchMember, listRoles, listChannels });
    close();
  };
  host.fetchMember = async function (guild, user) {
    const member = await fetchMember.call(this, guild, user);
    const name = guild === GUILD ? names.get(user) : undefined;
    return member && name ? { ...member, name } : member;
  };
  // Its text channels, as a real server lists them (for the channel pickers).
  host.listChannels = async function (guild) {
    if (guild !== GUILD) return listChannels.call(this, guild);
    return Object.entries(CHANNELS).map(([id, name], position) => ({ id, guild: GUILD, name, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
  host.listRoles = async function (guild) {
    const own = await listRoles.call(this, guild);
    if (guild !== GUILD) return own;
    // Below the bot's role (the test server's is at 10), as a reward's role must be.
    return [...own, ...ROLES.map((role, i): GuildRole => ({ ...role, position: 1 + i, managed: false, permissions: [], mentionable: false, hoist: false }))];
  };
  // The page keeps a 3-second gap between one person's XP changes, reward changes and Check reward roles. The
  // recording presses them back to back, so each press starts as if those seconds had passed.
  const pageAs = rig.pageAs.bind(rig);
  rig.pageAs = (who, op, name, args, as) => {
    if (op === "method") rig.exec("delete from core_cooldowns where guild = ? and module = 'leveling'", GUILD);
    return pageAs(who, op, name, args, as);
  };
}

const replay: ReplaySeed = {
  module: "leveling",
  async seed(rig: TemplateRig) {
    serverOf(rig);
    await seedServer(rig);
    for (const row of rig.query<{ user_id: string; name: string }>("select user_id, name from leveling_members where guild_id = ? and name != ''", GUILD)) names.set(row.user_id, row.name);
    const [top, second] = rig.query<{ user_id: string }>("select user_id from leveling_members where guild_id = ? and left_at = 0 and xp > 0 order by xp desc, user_id limit 2", GUILD);
    // Each settings form sends what it opened with (`was`), as the page binds it from leveling_admin.
    const opened = async () => {
      const run = await rig.pageAs("owner", "data", "leveling_admin", { view: "settings" });
      if (!run.outcome.ok) throw new Error(`leveling_admin settings: ${run.outcome.reason}: ${run.outcome.error}`);
      return (run.outcome.result as { was: Record<string, Record<string, unknown>> }).was;
    };
    const { earning, messages } = await opened();
    return {
      extra: [{ name: "leveling_board", args: { view: "top", page: 1, limit: 25, q: "mika" } }],
      names: {
        roles: Object.fromEntries(ROLES.map(role => [role.id, { name: role.name, color: role.color }])),
        channels: CHANNELS,
      },
      // Each kind of done words, in the order a manager would press them; Reset everyone last.
      press: [
        { method: "leveling_xp", args: { action: "give", target: top!.user_id, amount: 500 } },
        { method: "leveling_xp", args: { action: "take", target: second!.user_id, amount: 250 } },
        { method: "leveling_xp", args: { change: "set", leveling_member: IDS.bo, amount: 1_300 } },
        { method: "leveling_xp", args: { action: "reset", target: second!.user_id } },
        { method: "leveling_reward", args: { action: "add", level: 15, leveling_role: NIGHT_OWL } },
        { method: "leveling_reward", args: { what: "change", level: 15, new_level: 25, leveling_role: NIGHT_OWL } },
        { method: "leveling_reward", args: { what: "change", level: 10, leveling_role: CHATTERBOX } },
        { method: "leveling_reward", args: { what: "remove", level: 1 } },
        { method: "leveling_settings", args: {
          what: "earning", was: earning, xpMin: 20, xpMax: 30, leveling_cooldown: 60_000, leveling_bonusRoles: [BOOSTER], bonusMultiplier: 2, leveling_ignoredChannels: [IDS.spam], leveling_ignoredRoles: [],
        } },
        { method: "leveling_settings", args: { what: "messages", was: messages, announceLevels: "five", message: "GG {user}, you reached level {level}!", leveling_channel: IDS.levels } },
        { method: "leveling_settings", args: { what: "announce", announce: false } },
        { method: "leveling_settings", args: { what: "rewards", replace: true } },
        { method: "leveling_settings", args: { what: "recheck" } },
        { method: "leveling_xp", args: { action: "everyone" } },
      ],
    };
  },
};
export default replay;
