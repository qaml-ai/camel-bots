import type { TemplateRig } from "../template-harness.ts";
import { seedBusyServer } from "../templates-tickets-page-rig.ts";

// ReplaySeed's shape. The shared recorder lives on the page-replay branch.
type Args = Record<string, unknown>;
type Extras = {
  names?: Awaited<ReturnType<typeof seedBusyServer>>["names"];
  extra?: Array<{ name: string; args: Args }>;
  press?: Array<{ method: string; args: Args }>;
};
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
} satisfies Extras & { module: string; seed(rig: TemplateRig): Promise<Extras> };
export default tickets;
