// Giveaways' recorded page (tests/page-replay.ts): the dashboard tests' busy server (tests/templates-giveaways-page-seed.ts),
// a few weeks of giveaways in #giveaways, #events and #staff-room. Twelve that ended over the last 45 days (claims, a
// prize nobody claimed in time and its redraw, a skip, a late draw, an early end, one nobody entered, one whose entries
// were cleared), five running (one for a role, a long prize, extra entries for boosters), two ended today with prizes
// to claim, and a typo cancelled from the page. Recorded as the bot's owner (Ada), who sees every channel.
// The recording reads everything as Ada, so on top of the tests' server Ada has what a member's page is for: she joined
// the Steam gift card (#14) with 1 entry, then got the Server Booster role and joined Nitro (#13) with 3; she can't join
// the colour giveaway (#15, Level 10 only), and its card says why. #21 she won and hasn't claimed (it ended 20 hours
// ago, so it is the first row in Manage: Waiting to claim, with Reroll on her row), #22 she won and claimed, and #23
// ended a moment ago and is being drawn, with her entry in it. The staff room (#16) stays hidden from members.
// The test server names no channels and only its own roles, so this seed names them, and the members as they entered.
// The presses: a Join, a Leave, a Claim, an End, two Rerolls (a waiting winner's row, and a pick), a Start and a
// Settings save (from the form as it loaded, `was`), whose done words the mock shows. Winner DMs are off as the
// template ships (GIVEAWAYS_DM), so no press has a DM to refuse; End's words are the same either way, as the DM goes
// later from the queue.
import type { ReplaySeed } from "../page-replay.ts";
import type { TemplateRig } from "../template-harness.ts";
import {
  ADA, BO, CHANNEL_NAMES, CHANNELS, CY, DAY, GUILD, HOUR, KAI, NEWBIE, P, PEOPLE, ROLE_NAMES, ROLES, seed as seedGiveaways, snowflake, writeEnded, type Person,
} from "../templates-giveaways-page-seed.ts";

const users = Object.fromEntries([ADA, BO, CY, KAI, NEWBIE, ...PEOPLE].map(person => [person.id, person.name]));

async function ok(run: Promise<{ outcome: { ok: boolean; error?: string } } | undefined>, what: string): Promise<void> {
  const done = await run;
  if (!done?.outcome.ok) throw new Error(`giveaways' replay seed: ${what}: ${done?.outcome.error ?? "nothing ran"}`);
}

/** A giveaway past its end whose draw is running (its round started, nobody drawn yet), with its entries. */
function writeDrawing(rig: TemplateRig, number: number, o: { prize: string; winners: number; host: Person; entrants: Array<[Person, number]> }, ends: number): void {
  const tickets = o.entrants.reduce((sum, [, n]) => sum + n, 0), starts = ends - 2 * DAY;
  rig.execIn(GUILD, `insert into giveaways_giveaways (guild_id, number, channel_id, message_id, host_id, host_name, prize, about, winners, role_id, level, ping_role, status, starts_at,
    ends_at, ended_at, ended_by, late_ms, entries, tickets, shown_entries, shown_at, seed, round, step, tries, redraws, round_by, busy_since)
    values (?, ?, ?, ?, ?, ?, ?, '', ?, null, 0, null, 'running', ?, ?, null, '', 0, ?, ?, ?, ?, ?, 1, 'draw', 0, 0, '', 0)`,
  GUILD, number, CHANNELS.giveaways, snowflake(2 * DAY), o.host.id, o.host.name, o.prize, o.winners, starts, ends, o.entrants.length, tickets, o.entrants.length, ends,
  "0123456789abcdef0123456789abcdef");
  o.entrants.forEach(([person, n], at) => rig.execIn(GUILD, "insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, ?, ?, ?, ?, ?)",
    GUILD, number, person.id, person.name, n, starts + (at + 1) * 23 * 60_000));
}

const seed: ReplaySeed = {
  module: "giveaways",
  names: { users, roles: ROLE_NAMES, channels: CHANNEL_NAMES },
  async seed(rig) {
    // The seed's server lasts as long as the rig (seedServer): a seed recorded after this one gets the plain test server.
    const { posts } = await seedGiveaways(rig);
    const { mika, noor, tov, quill, lumen, sable, kato, ash, bea, juno, pixel, ivy } = P;
    const now = Date.now();
    // Ada's entries, as she pressed Join on the posts: one entry in the Steam gift card, then 3 in Nitro as a booster.
    await ok(rig.click("giveaways:join:14", { messageId: posts.get(14), user: ADA, guild: GUILD }), "Ada joining #14");
    rig.roles.set(ADA.id, new Set([ROLES.booster]));
    await ok(rig.click("giveaways:join:13", { messageId: posts.get(13), user: ADA, guild: GUILD }), "Ada joining #13");
    // Her prize to claim (2 days to claim, from the draw an hour after the end), and one she claimed.
    const headset = now - 20 * HOUR;
    writeEnded(rig, GUILD, 21, { prize: "Wireless gaming headset", days: 0, ends: headset,
      entrants: [[ADA, 3], [mika, 1], [noor, 1], [ash, 1], [kato, 1], [pixel, 1]], drawn: [{ who: ADA, status: "won", claimBy: headset + HOUR + 2 * DAY }] }, now);
    const emoji = now - 3 * DAY;
    writeEnded(rig, GUILD, 22, { prize: "Custom emoji slot", days: 3, ends: emoji, channel: CHANNELS.events,
      entrants: [[ADA, 3], [lumen, 1], [sable, 1], [juno, 1]], drawn: [{ who: ADA, status: "claimed", claimBy: emoji + HOUR + 2 * DAY, claimedAt: emoji + 5 * HOUR }] }, now);
    // Ended 30 seconds ago and being drawn: her entry is in it.
    writeDrawing(rig, 23, { prize: "800 Robux gift card", winners: 2, host: KAI,
      entrants: [[ADA, 1], [mika, 1], [tov, 1], [quill, 1], [juno, 1], [ivy, 1], [bea, 1], [BO, 3]] }, now - 30_000);
    // What the Settings form loads, and sends back as `was`.
    const loaded = await rig.pageAs("owner", "data", "giveaways_admin", {});
    if (!loaded.outcome.ok) throw new Error(`giveaways' replay seed: the settings read failed: ${loaded.outcome.error}`);
    const was = (loaded.outcome.result as { settings: Record<string, unknown> }).settings;
    return {
      extra: [
        { name: "giveaways_board", args: { view: "ended", page: 1, limit: 10, q: "steam" } },
        { name: "giveaways_admin", args: { view: "list", show: "all", page: 1, limit: 10, q: "steam" } },
        { name: "giveaways_preview", args: { action: "start", prize: "Discord Nitro, 3 months", about: "For the server's **2,000th** member.", winners: 3, giveaways_runs_for: 3 * DAY, giveaways_post_channel: CHANNELS.giveaways } },
      ],
      press: [
        { method: "giveaways_entry", args: { action: "join", giveaway: 17 } },
        { method: "giveaways_entry", args: { action: "leave", giveaway: 13 } },
        { method: "giveaways_entry", args: { action: "claim", giveaway: 21 } },
        { method: "giveaways_run", args: { action: "end", giveaway: 14 } },
        { method: "giveaways_run", args: { action: "reroll", giveaway: 21, member: ADA.id } },
        { method: "giveaways_run", args: { action: "reroll", giveaway: 4, member: P.tov.id } },
        { method: "giveaways_run", args: { action: "start", prize: "Discord Nitro, 3 months", about: "", winners: 3, giveaways_runs_for: 3 * DAY, giveaways_post_channel: CHANNELS.giveaways } },
        { method: "giveaways_settings", args: { giveaways_channel: CHANNELS.giveaways, giveaways_log_channel: CHANNELS.log, giveaways_account_age: 3 * DAY, giveaways_member_age: 0, giveaways_blocked_roles: [ROLES.muted], giveaways_bonus_roles: [ROLES.booster], bonus_entries: 2, giveaways_claim_time: 2 * DAY, message: "", was } },
      ],
    };
  },
};
export default seed;
