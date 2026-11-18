// Economy's recorded page (tests/page-replay.ts): the server tests/templates-economy-page-seed.ts makes, a few weeks of
// earning, shopping and requests. 28 members with coins (one frozen, one with a 60-character name), 14 items for sale
// and two more (hidden, sold out), a coin boost on, two jobs and a role pay, seven Shout-outs used (two done), 14 days of
// daily, work, chat and casino for the chart. The test server names no channels, so this one has the channels a real
// economy server has. The presses keep the done words of a buy, a staff gift, a new shop item, a request marked done,
// a role pay and the boost ended.
import { IDS, type TemplateRig } from "../template-harness.ts";
import { cy, patchHost, roles, seed as seedServer } from "../templates-economy-page-seed.ts";

// tests/page-replay.ts's ReplaySeed (on main since #828; this branch was cut before it). When main is merged, this
// block becomes `import type { ReplaySeed } from "../page-replay.ts";`.
type Args = Record<string, unknown>;
interface ReplayNames { users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string> }
interface SeedResult { extra?: Array<{ name: string; args: Args }>; press?: Array<{ method: string; args: Args }>; names?: ReplayNames }
interface ReplaySeed { module: string; modules?: string[]; seed(rig: TemplateRig): Promise<SeedResult | void> }

const CHANNELS: Record<string, string> = { [IDS.general]: "general", [IDS.levels]: "coin-log", [IDS.spam]: "shop-requests" };
const COLORS: Record<string, number> = { VIP: 0xf1c40f, Crew: 0x3498db, Gold: 0xe67e22, Steward: 0x95a5a6 };

let patched = false;
const seed: ReplaySeed = {
  module: "economy",
  async seed(rig) {
    if (!patched) patchHost();
    patched = true;
    const { items, requests } = await seedServer(rig);
    return {
      names: {
        channels: CHANNELS,
        roles: Object.fromEntries(roles.map(role => [role.id, { name: role.name, color: COLORS[role.name] ?? 0 }])),
      },
      extra: [{ name: "economy_records", args: { view: "members", page: 1, limit: 10, show: "all", q: "mika" } }],
      press: [
        { method: "economy_item", args: { item: items.Gold!, what: "buy", price: 650 } },
        { method: "economy_change", args: { member: cy.id, what: "give", amount: 250, reason: "Won the art contest" } },
        { method: "economy_shop", args: { item: 0, what: "save", name: "Custom color", price: 1500, kind: "collectible", description: "Staff give you a color role of your choice.", limit: 1 } },
        { method: "economy_staff", args: { what: "done", request: requests.open[0]! } },
        { method: "economy_staff", args: { what: "pay", economy_role: IDS.roleA, coins: 50 } },
        { method: "economy_staff", args: { what: "end_boost" } },
      ],
    };
  },
};
export default seed;
