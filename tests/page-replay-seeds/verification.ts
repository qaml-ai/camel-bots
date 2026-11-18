// A busy server after a stream: people waiting for staff, people stuck part-way, people turned away, a month of
// activity. The new server has verification added and nobody through it yet.
import { TEXT } from "../../templates/lib/verification/config.ts";
import type { ReplaySeed } from "../page-replay.ts";
import { A, DAY, MINUTE, JOINED, LOGS, ok, replayChannels, seedBusy } from "../templates-verification-rig.ts";

const busy = {
  module: "verification",
  search: ["zzzz"],
  async seed(rig) {
    const { users, role } = await seedBusy(rig);
    return { names: { users, channels: replayChannels, roles: { [role]: { name: "Verified", color: 0 } } } };
  },
} satisfies ReplaySeed;
export default busy;

/** A new server: verification added, nothing set up and nobody waiting. Its channels are there to pick from. */
export const empty = {
  module: "verification",
  async seed() {
    return { names: { channels: replayChannels } };
  },
} satisfies ReplaySeed;

/** A burst of new accounts. The staff alert works, but the bot can't post in the log channel. */
export const raid = {
  ...busy,
  async seed(rig) {
    rig.refuse.set(LOGS, "Missing Permissions");
    const result = await busy.seed(rig);
    const now = Date.now();
    rig.exec(`with recursive burst(n, made, waited) as (
        values(1, ?, ?) union all select n + 1, made - 60000, waited + 100 from burst where n < 300)
      insert into verification_members (guild_id, user_id, name, status, at, joined_at, account_at, reason)
      select ?, cast(((made - 1420070400000) << 22) + n as text), 'New arrival ' || n, 'pending', waited, waited - 60000, made, ? from burst`,
      now - 2 * DAY, now - MINUTE, A, TEXT.reasons.raid);
    rig.exec(`insert into verification_events (guild_id, user_id, kind, at, account_at, young)
      select guild_id, user_id, kind, case kind when 'join' then joined_at when 'start' then at - 10000 else at end,
        case when kind = 'staff' then 0 else account_at end, case when kind = 'staff' then 0 else 1 end
      from verification_members cross join (select 'join' as kind union all select 'start' union all select 'staff')
      where guild_id = ? and status = 'pending' and reason = ?`, A, TEXT.reasons.raid);
    for (const row of rig.query<{ user_id: string; name: string; joined_at: number }>(
      "select user_id, name, joined_at from verification_members where guild_id = ? and reason = ?", A, TEXT.reasons.raid)) {
      result.names.users[row.user_id] = row.name;
      JOINED.set(row.user_id, row.joined_at);
    }
    ok(await rig.pageAs("owner", "method", "verification_act", { action: "raid_on" }));
    return result;
  },
} satisfies ReplaySeed;

/** The server still has its people and Verified role after losing the panel. */
export const unset = {
  ...busy,
  async seed(rig) {
    const result = await busy.seed(rig);
    rig.exec("update verification_servers set panel_channel = null, panel_message = null where guild_id = ?", A);
    return result;
  },
} satisfies ReplaySeed;
