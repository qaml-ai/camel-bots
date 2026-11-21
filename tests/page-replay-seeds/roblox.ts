// Roblox's recorded page (tests/page-replay.ts): Ace Military's Discord, a few weeks in. The people, binds, rank log
// and game post are seedRobloxServer's (tests/templates-roblox-page-seed.ts, the page tests' board): 30 linked members
// (a page and a bit), five held back for each requirement, one let in by Ada, one who unlinked with roles kept, two not
// in the group; 40 rank changes up and down the ladder (by Ada and Bo, an application, seen on Roblox, the previous
// group, one long reason); a deleted role among the binds. Then, through the real module: the ranking key saved and
// found by the hourly sweep, and Staff Sergeant above the bot's role (mochi), so a rank change on Roblox that gives it is
// refused and the page has the problem to show, in its notice and on the Roles tab.
//
// VARIANTS are the key's other states and the page's other moments, each the same server with one thing changed
// (replay/roblox-<variant>.json); `empty` is a new server where nothing has happened yet.
import type { ReplaySeed, SeedResult } from "../page-replay.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { GROUP, LOG, RANKS, ROLE, ok, setRoblox, specRoblox, type FakeRoblox } from "../templates-roblox-rig.ts";
import { CHANNEL_NAMES, SEED_AT, installPageDiscord, seedRobloxServer, type RobloxSeed } from "../templates-roblox-page-seed.ts";

const ADA = { id: IDS.ada, name: "Ada" };
const NAMES = {
  roles: {
    [ROLE.linked]: { name: "Verified", color: 0x57f287 }, [ROLE.recruit]: { name: "Recruit", color: 0x95a5a6 },
    [ROLE.private]: { name: "Private", color: 0x3498db }, [ROLE.sergeant]: { name: "Sergeant", color: 0xe67e22 },
    [ROLE.staffSergeant]: { name: "Staff Sergeant", color: 0xe74c3c },
  },
  channels: { ...CHANNEL_NAMES },
};
/** One word that finds rows in both searchable lists (a member, and their rank changes), one that finds nothing. */
const SEARCH = ["River", "zzzz"];

type World = { rig: TemplateRig; roblox: FakeRoblox; board: RobloxSeed };
type Key = "ready" | "missing" | "unchecked";

/** The server, with the key saved (or not) and the hourly sweep run (or not). */
async function server(rig: TemplateRig, key: Key): Promise<World> {
  // Staff Sergeant sits above the bot's own role, mochi.
  installPageDiscord({ [ROLE.staffSergeant]: 10 });
  rig.botRole = { id: "400000000000000098", name: "mochi", position: 5 };
  const roblox = specRoblox();
  rig.roblox = roblox;
  const board = await seedRobloxServer(rig, roblox);
  // A long group name, as real ones are.
  rig.exec("update roblox_servers set group_name = 'Ace Military Coalition | Official Army Group' where guild_id = ?", IDS.guildA);
  if (key === "ready") rig.secrets.add("ROBLOX_API_KEY");
  if (key !== "unchecked") ok(await rig.schedule("core:sweep"));
  // Maple was made Staff Sergeant on Roblox; the bot's role is below Staff Sergeant, so Discord refuses it.
  roblox.join(board.plain.roblox, GROUP, 60);
  rig.refuseRoles.set(ROLE.staffSergeant, "Missing Permissions");
  ok(await rig.click(`roblox:who:u:${board.plain.id}`, { user: ADA }));
  rig.refuseRoles.clear();
  // It happened when the seed's day began, as a problem a real server has had a while.
  rig.exec("update core_problems set at = ? where purpose = 'roblox-roles'", SEED_AT);
  return { rig, roblox, board };
}

/** A rank card's change that Roblox (or camel's limit) refuses: the card records it, as a page press can't. */
async function refusedRank(w: World, said: string): Promise<void> {
  const opened = ok(await w.rig.command("roblox rank", { member: w.board.holder.id, reason: "Passed the NCO course" }));
  const [card] = w.rig.query<{ id: number }>("select id from roblox_cards order by id desc limit 1");
  w.roblox.setRankFails = said;
  ok(await w.rig.click(`roblox:rk:${card!.id}:s`, { user: ADA, values: ["50"], messageId: w.rig.lastMessageId(opened) }));
  w.roblox.setRankFails = null;
}

const result = (w: World): SeedResult => ({
  press: [
    { method: "roblox_update", args: { member: w.board.notIn.id } },
    { method: "roblox_let_in", args: { member: w.board.young.id } },
    { method: "roblox_rank", args: { member: w.board.holder.id, rank: 50, reason: "Passed the NCO course" } },
    { method: "roblox_update_everyone", args: {} },
    { method: "roblox_settings", args: { action: "logs", roblox_logChannel: LOG, roblox_rankLog: RANKS, roblox_showRobloxChanges: true } },
  ],
});

/** A variant: the same server, then `change`. Its presses are the default's (left out: some would be refused there). */
const variant = (key: Key, change: (w: World) => Promise<void> | void): ReplaySeed => ({
  module: "roblox", names: NAMES,
  async seed(rig) {
    await change(await server(rig, key));
  },
});

const seed: ReplaySeed = {
  module: "roblox",
  names: NAMES,
  search: SEARCH,
  async seed(rig) {
    return result(await server(rig, "ready"));
  },
};
export default seed;

/** A new server: the bot was added and nothing has happened yet (the first event makes the tables, nothing else). */
export const empty: ReplaySeed = {
  module: "roblox",
  names: NAMES,
  search: SEARCH,
  async seed(rig) {
    installPageDiscord();
    rig.roblox = specRoblox();
    ok(await rig.schedule("core:sweep"));
  },
};

export const VARIANTS: Readonly<Record<string, ReplaySeed>> = {
  /** No key saved: the sweep found none. */
  "no-key": variant("missing", () => {}),
  /** The bot hasn't looked for the key yet (no sweep since the module came). */
  "not-checked": variant("unchecked", () => {}),
  /** Roblox refused the key at a rank card's press. */
  "key-refused": variant("ready", w => refusedRank(w, "Roblox refused the API key supplied for this group")),
  /** camel's limit paused rank changes. */
  "paused": variant("ready", w => refusedRank(w, "Safety limits stopped this bot's rank changes")),
  /** Update everyone running: the progress bar instead of the button. */
  "running": variant("ready", async w => {
    ok(await w.rig.pageAs("owner", "method", "roblox_update_everyone"));
    w.rig.exec("update roblox_servers set everyone = json_set(everyone, '$.done', 12) where guild_id = ?", IDS.guildA);
  }),
  /**
   * Not set up yet: the bot was added and staff haven't run setup, so nobody is linked here, no group is picked, no key
   * was looked for, nothing follows a rank and no game is set: the notice, and no Update everyone.
   */
  "not-set-up": variant("unchecked", w => {
    for (const table of ["roblox_people", "roblox_ranks", "roblox_binds", "core_problems", "roblox_counters"]) w.rig.exec(`delete from ${table}`);
    w.rig.exec("update roblox_servers set setup_at = 0, group_name = '', game_universe = 0, game_place = 0, game_name = '', game_message = '', game_shown = '', everyone_last = '' where guild_id = ?", IDS.guildA);
    setRoblox(w.rig, { ready: false, group: 0, game: "", gameChannel: null, linkedRole: null });
  }),
  /** No game: the Game tab's empty state. */
  "no-game": variant("ready", w => {
    w.rig.exec("update roblox_servers set game_universe = 0, game_place = 0, game_name = '', game_message = '', game_shown = '' where guild_id = ?", IDS.guildA);
  }),
};
