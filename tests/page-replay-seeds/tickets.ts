// A busy support server: open tickets of every state and type, a closed month with ratings, staff and their stats.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { seedBusyServer } from "../templates-tickets-page-rig.ts";

const tickets = {
  module: "tickets",
  async seed(rig) {
    const { names, numbers } = await seedBusyServer(rig);
    return {
      names,
      extra: [
        { name: "tickets_tickets", args: { view: "open", show: "all", type: "all", q: "Mika", page: 1, limit: 10 } },
        { name: "tickets_tickets", args: { view: "closed", when: "all", type: "all", rating: "low", page: 1, limit: 10 } },
      ],
      press: [{ method: "tickets_act", args: { action: "claim", number: numbers.urgent } }],
    };
  },
} satisfies ReplaySeed;
export default tickets;

/** A new server: tickets added and nothing opened yet. Its channels are there to pick from. */
export const empty = {
  module: "tickets",
  async seed() {
    return { names: { channels: { [IDS.general]: "general" } } };
  },
} satisfies ReplaySeed;
