// A month at Lantern Club, with busier weekends, forty notes from staff, rules, files, setup and tickets,
// and a live Ask the staff card beside claimed, private and voice requests. The extra views show repeated
// questions about the late ferry, poorly rated notes and questions that went to staff.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS } from "../template-harness.ts";
import { utcDay } from "../../templates/lib/helpdesk/store.ts";
import { ADA, BO, CY, DEE, channels, freshWords, people, requestProblem, seedBusy } from "../templates-helpdesk-page-rig.ts";

const names = { channels, users: Object.fromEntries([ADA, BO, CY, DEE, ...people].map(p => [p.id, p.name])), roles: { [IDS.roleA]: { name: "Welcome hosts", color: 0x397969 } } };

const replay: ReplaySeed = {
  module: "helpdesk",
  async seed(rig) {
    await seedBusy(rig);
    const page = { page: 1, limit: 10 };
    return {
      names,
      extra: [
        { name: "helpdesk_questions", args: { view: "unanswered", q: freshWords, ...page } },
        { name: "helpdesk_notes", args: { source: "all", show: "flagged", order: "used", ...page } },
        { name: "helpdesk_questions", args: { view: "all", what: "handed", rating: "all", ...page } },
      ],
    };
  },
};
export default replay;

/** A new server: the help desk added, no notes and no questions yet. Its channels are there to pick from. */
export const empty: ReplaySeed = {
  module: "helpdesk",
  async seed() {
    return { names: { channels } };
  },
};

/**
 * The same month on a bad day: the bot can't post in the help requests channel (the notice, core's words and the
 * channel, Check the channel again), and the bot's AI allowance for today is used (AI answers paused).
 */
export const down: ReplaySeed = {
  module: "helpdesk",
  async seed(rig) {
    await seedBusy(rig);
    requestProblem(rig);
    rig.exec("update helpdesk_state set ai_off = ? where guild_id = ?", utcDay(), IDS.guildA);
    return { names };
  },
};
