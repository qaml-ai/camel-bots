// A month at Lantern Club, with busier weekends, forty notes from staff, rules, files, setup and tickets,
// and a live Ask the staff card beside claimed, private and voice requests. The extra views show repeated
// questions about the late ferry, poorly rated notes and questions that went to staff.
import { IDS, type TemplateRig } from "../template-harness.ts";
import { ADA, BO, CY, DEE, channels, freshWords, people, seedBusy } from "../templates-helpdesk-page-rig.ts";

// At integration this becomes: import type { ReplaySeed } from "../page-replay.ts"
type Args = Record<string, unknown>;
interface ReplayFetch { name: string; args: Args }
interface ReplayPress { method: string; args: Args }
interface ReplayNames { users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string> }
interface SeedResult { extra?: ReplayFetch[]; press?: ReplayPress[]; names?: ReplayNames }
interface ReplaySeed { module: string; modules?: string[]; seed(rig: TemplateRig): Promise<SeedResult | void>; extra?: ReplayFetch[]; press?: ReplayPress[]; names?: ReplayNames }

const replay: ReplaySeed = {
  module: "helpdesk",
  async seed(rig) {
    await seedBusy(rig);
    const page = { page: 1, limit: 10 };
    return {
      names: { channels, users: Object.fromEntries([ADA, BO, CY, DEE, ...people].map(p => [p.id, p.name])), roles: { [IDS.roleA]: { name: "Welcome hosts", color: 0x397969 } } },
      extra: [
        { name: "helpdesk_questions", args: { view: "unanswered", q: freshWords, ...page } },
        { name: "helpdesk_notes", args: { source: "all", show: "flagged", order: "used", ...page } },
        { name: "helpdesk_questions", args: { view: "all", what: "handed", rating: "all", ...page } },
      ],
    };
  },
};
export default replay;
