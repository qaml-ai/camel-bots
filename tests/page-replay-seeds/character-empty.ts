// The character's page in a server where nobody has talked to it yet (an `-empty` variant for the replay follow-up,
// which keys recordings by file name: replay/character-empty.json): its tables made, no notes, no people, the default
// settings, nothing changed on the page. Not in index.ts until the follow-up can record a variant.
import type { ReplaySeed } from "../page-replay.ts";
import { ready } from "../templates-character-page-seed.ts";

const seed: ReplaySeed = {
  module: "character",
  async seed(rig) {
    await ready(rig);
  },
};
export default seed;
