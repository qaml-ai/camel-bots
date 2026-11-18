// Roblox's recorded page (tests/page-replay.ts): Ace Military's Discord, a few weeks in. The people, binds, rank log
// and game post are seedRobloxServer's (tests/templates-roblox-page-seed.ts, the page tests' board): 30 linked members
// (a page and a bit), five held back for each requirement, one let in by Ada, one who unlinked with roles kept, two not
// in the group; 40 rank changes (by Ada and Bo, an application, seen on Roblox, another group, one long reason); a
// deleted role among the binds. Then, through the real module: the ranking key saved and found by the hourly sweep,
// and a rank change on Roblox that Discord refused a role for, so the page has a problem to show.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { GROUP, LOG, RANKS, ROLE, ok, specRoblox } from "../templates-roblox-rig.ts";
import { GAME_CHANNEL, installPageDiscord, seedRobloxServer } from "../templates-roblox-page-seed.ts";

const seed: ReplaySeed = {
  module: "roblox",
  names: {
    roles: {
      [ROLE.linked]: { name: "Verified", color: 0x57f287 }, [ROLE.recruit]: { name: "Recruit", color: 0x95a5a6 },
      [ROLE.private]: { name: "Private", color: 0x3498db }, [ROLE.sergeant]: { name: "Sergeant", color: 0xe67e22 },
      [ROLE.staffSergeant]: { name: "Staff Sergeant", color: 0xe74c3c },
    },
    channels: { [LOG]: "roblox-log", [RANKS]: "rank-log", [GAME_CHANNEL]: "game-status" },
  },
  async seed(rig) {
    installPageDiscord();
    const roblox = specRoblox();
    rig.roblox = roblox;
    const board = await seedRobloxServer(rig, roblox);
    // A long group name, as real ones are.
    rig.exec("update roblox_servers set group_name = 'Ace Military Coalition | Official Army Group' where guild_id = ?", IDS.guildA);
    rig.secrets.add("ROBLOX_API_KEY");
    ok(await rig.schedule("core:sweep"));
    // Maple was made Staff Sergeant on Roblox; the bot's role is below Staff Sergeant, so Discord refuses it.
    roblox.join(board.plain.roblox, GROUP, 60);
    rig.refuseRoles.set(ROLE.staffSergeant, "Missing Permissions");
    ok(await rig.click(`roblox:who:u:${board.plain.id}`, { user: { id: IDS.ada, name: "Ada" } }));
    rig.refuseRoles.clear();
    return {
      extra: [
        { name: "roblox_members", args: { show: "all", page: 1, limit: 25, q: "River" } },
        { name: "roblox_ranks", args: { show: "all", page: 1, limit: 25, q: "Patrol" } },
      ],
      press: [
        { method: "roblox_update", args: { member: board.notIn.id } },
        { method: "roblox_let_in", args: { member: board.young.id } },
        { method: "roblox_rank", args: { member: board.holder.id, rank: 50, reason: "Passed the NCO course" } },
        { method: "roblox_update_everyone", args: {} },
        { method: "roblox_settings", args: { action: "logs", roblox_logChannel: LOG, roblox_rankLog: RANKS, roblox_showRobloxChanges: true } },
      ],
    };
  },
};
export default seed;
