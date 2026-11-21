// A busy server after a stream: people waiting for staff, people stuck part-way, people turned away, a month of
// activity, most decisions by two staff members. The new server has verification added and nobody through it yet.
import { TEXT } from "../../templates/lib/verification/config.ts";
import type { ReplaySeed } from "../page-replay.ts";
import { A, DAY, MINUTE, JOINED, LOGS, STAFF, STAFF_ROLE, account, answerQuestion, configure, decisions, general, ok, press, replayChannels, seedBusy, setUp, tap } from "../templates-verification-rig.ts";

/**
 * The recordings keep every row's window, so they stay under 512 KB with fewer people than the tests' seed: four who
 * got in besides Rowan, and none part-way for more than 10 days (a longer filter shows the 3-day ones).
 */
async function leanBusy(rig: Parameters<ReplaySeed["seed"]>[0]) {
  const seeded = await seedBusy(rig, { verified: 4 });
  const old = "select user_id from verification_members where guild_id = ? and status = 'started' and at < ?";
  rig.exec(`delete from verification_events where guild_id = ? and user_id in (${old})`, A, A, Date.now() - 10 * DAY);
  rig.exec(`delete from verification_members where guild_id = ? and user_id in (${old})`, A, A, Date.now() - 10 * DAY);
  return seeded;
}

/** The server's roles as the pictures name them: the Verified role setup made, and the staff role (as the help desk's). */
const roles = (verified: string) => ({ [verified]: { name: "Verified", color: 0 }, [STAFF_ROLE]: { name: "Welcome hosts", color: 0x397969 } });

const busy = {
  module: "verification",
  // Noor isn't waiting or turned away (no match there), and is part-way and in Activity (a match).
  search: ["Noor"],
  async seed(rig) {
    const { users, role } = await leanBusy(rig);
    return { names: { users, channels: replayChannels, roles: roles(role!) } };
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

/**
 * A raid on a server set up this morning: 300 new accounts waiting, raid mode on, and the bot refused in the log
 * channel (a Needs fixing line). Only the raid's people, so the recording stays under 512 KB.
 */
export const raid = {
  module: "verification",
  async seed(rig) {
    await rig.command("help");
    const { role } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS, beforeSetup: false, staffYounger: 7 * DAY });
    general(rig, { staffRoles: [STAFF_ROLE] });
    decisions(rig, { genuine: 0.5 });
    rig.refuse.set(LOGS, "Missing Permissions");
    // One person through the check before the burst: the log post the bot can't make is the problem line.
    const first = account(2.1, "Mira Vale");
    JOINED.set(first.id, Date.now() - 8 * MINUTE);
    await answerQuestion(rig, first, await tap(rig, first, await press(rig, first)), "My friend is building here.");
    const now = Date.now();
    rig.exec(`with recursive burst(n, made, waited) as (
        values(1, ?, ?) union all select n + 1, made - 60000, waited + 100 from burst where n < 300)
      insert into verification_members (guild_id, user_id, name, status, at, joined_at, account_at, reason)
      select ?, cast(((made - 1420070400000) << 22) + n as text), 'New arrival ' || n, 'pending', waited, waited - 60000, made, ? from burst`,
      now - 2 * DAY, now - 3 * MINUTE, A, TEXT.reasons.raid);
    rig.exec(`insert into verification_events (guild_id, user_id, kind, at, account_at, young)
      select guild_id, user_id, kind, case kind when 'join' then joined_at when 'start' then at - 10000 else at end,
        case when kind = 'staff' then 0 else account_at end, case when kind = 'staff' then 0 else 1 end
      from verification_members cross join (select 'join' as kind union all select 'start' union all select 'staff')
      where guild_id = ? and status = 'pending' and reason = ?`, A, TEXT.reasons.raid);
    const users: Record<string, string> = { [first.id]: first.name };
    for (const row of rig.query<{ user_id: string; name: string; joined_at: number }>(
      "select user_id, name, joined_at from verification_members where guild_id = ? and reason = ?", A, TEXT.reasons.raid)) {
      users[row.user_id] = row.name;
      JOINED.set(row.user_id, row.joined_at);
    }
    ok(await rig.pageAs("owner", "method", "verification_act", { action: "raid_on" }));
    return { names: { users, channels: replayChannels, roles: roles(role!) } };
  },
} satisfies ReplaySeed;

/**
 * The server still has its people and Verified role after losing the panel. Its newest event is someone getting in
 * whose verification Wren took a moment later, so Activity's first row opens a removed person.
 */
export const unset = {
  ...busy,
  search: [],
  async seed(rig) {
    const { users, role, removed, wren } = await leanBusy(rig);
    rig.exec("update verification_servers set panel_channel = null, panel_message = null where guild_id = ?", A);
    const now = Date.now(), gone = removed[0]!;
    rig.exec("update verification_members set at = ?, by = ? where guild_id = ? and user_id = ?", now - 5_000, wren.id, A, gone.id);
    rig.exec(`insert into verification_events (guild_id, user_id, kind, at, account_at, young) values (?, ?, 'start', ?, 0, 0), (?, ?, 'pass', ?, 0, 0)`,
      A, gone.id, now - 40_000, A, gone.id, now - 15_000);
    return { names: { users, channels: replayChannels, roles: roles(role!) } };
  },
} satisfies ReplaySeed;
