// Dice's recorded page (tests/page-replay.ts): a tabletop server's month, from the page tests' seed
// (tests/templates-dice-page-rig.ts, seedDice) made busier. 25 saved rolls (one with a long note), 40 players (one with a
// long name), 320 rolls and coin flips over the last 29 days with natural 20s and 1s at a d20's rate. Everything is
// written as the module writes it (its own writeSaved and keepRoll), then put in the server's kv table.
// `empty`: a new server, the bot just added and someone's /pick its only event (picks keep no history).
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { ok, savedRolls, savedVersionOf, seedRig } from "../templates-dice-page-rig.ts";

/** One word that finds rolls and players (Rowan, Rook, Bramble…), one that finds nothing. */
const SEARCH = ["ro", "zzzz"];
/** A tabletop server's channels (dice picks none; the recording's server lists hold them). */
const CHANNELS: Record<string, string> = {
  [IDS.general]: "general", "200000000000000101": "dice-rolls", "200000000000000102": "tavern", "200000000000000103": "session-notes",
};

const seed: ReplaySeed = {
  module: "dice",
  search: SEARCH,
  async seed(rig) {
    const now = Date.now();
    const summary = await seedRig(rig, IDS.guildA, now, { players: 40, entries: 320 });
    const members = Object.fromEntries(summary.entries.map(entry => [entry.u, entry.n]));
    return {
      names: { channels: CHANNELS, members },
      press: [
        { method: "dice_save", args: { dice_rolls: savedRolls(now).map(({ name, dice, note }) => ({ name, dice, ...(note ? { note } : {}) })),
          version: await savedVersionOf(rig) } },
        { method: "dice_try", args: { dice_roll: "4d6kh3" } },
        { method: "dice_try", args: { dice_roll: "fireball" } },
        { method: "dice_clear", args: {} },
      ],
    };
  },
};
export default seed;

export const empty: ReplaySeed = {
  module: "dice",
  search: SEARCH,
  async seed(rig) {
    ok(await rig.command("fun pick", { options: "tea, coffee" }));
    return { names: { channels: CHANNELS } };
  },
};
