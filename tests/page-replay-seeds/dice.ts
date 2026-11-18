// Dice's recorded page (tests/page-replay.ts): a tabletop server's month, from the page tests' seed
// (tests/templates-dice-page-rig.ts, seedDice) made busier. 25 saved rolls (one with a long note), 40 players (one with a
// long name), 320 rolls and coin flips over the last 29 days with natural 20s and 1s at a d20's rate. Everything is
// written as the module writes it (its own writeSaved and keepRoll), then put in the server's kv table.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { savedRolls, seedRig } from "../templates-dice-page-rig.ts";

const seed: ReplaySeed = {
  module: "dice",
  async seed(rig) {
    const now = Date.now();
    await seedRig(rig, IDS.guildA, now, { players: 40, entries: 320 });
    return {
      extra: [
        { name: "dice_rolls", args: { show: "all", page: 1, limit: 25, q: "fireball" } },
        { name: "dice_people", args: { page: 1, limit: 25, q: "ro" } },
      ],
      press: [
        { method: "dice_save", args: { dice_rolls: savedRolls(now).map(({ name, dice, note }) => ({ name, dice, ...(note ? { note } : {}) })) } },
        { method: "dice_try", args: { dice_roll: "4d6kh3" } },
        { method: "dice_clear", args: {} },
      ],
    };
  },
};
export default seed;
