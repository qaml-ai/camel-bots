import type { TemplateRig } from "../template-harness.ts";
import { replayChannels, seedBusy } from "../templates-verification-rig.ts";

// Replace these local ReplaySeed types with the import from tests/page-replay.ts when that branch lands.
interface ReplayFetch { name: string; args: Record<string, unknown> }
interface ReplayPress { method: string; args: Record<string, unknown> }
interface ReplayNames { users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string> }
interface SeedResult { extra?: ReplayFetch[]; press?: ReplayPress[]; names?: ReplayNames }
interface ReplaySeed { module: string; modules?: string[]; seed(rig: TemplateRig): Promise<SeedResult | void>; extra?: ReplayFetch[]; press?: ReplayPress[]; names?: ReplayNames }

export default {
  module: "verification",
  async seed(rig) {
    const { users } = await seedBusy(rig);
    return { names: { users, channels: replayChannels } };
  },
} satisfies ReplaySeed;
