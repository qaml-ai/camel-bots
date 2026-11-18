// A busy server after a stream: people waiting for staff, people stuck part-way, people turned away, a month of
// activity. The new server has verification added and nobody through it yet.
import type { ReplaySeed } from "../page-replay.ts";
import { replayChannels, seedBusy } from "../templates-verification-rig.ts";

export default {
  module: "verification",
  search: ["zzzz"],
  async seed(rig) {
    const { users } = await seedBusy(rig);
    return { names: { users, channels: replayChannels } };
  },
} satisfies ReplaySeed;

/** A new server: verification added, nothing set up and nobody waiting. Its channels are there to pick from. */
export const empty = {
  module: "verification",
  async seed() {
    return { names: { channels: replayChannels } };
  },
} satisfies ReplaySeed;
