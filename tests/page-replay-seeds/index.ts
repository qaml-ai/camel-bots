// The seeds of the recorded pages (tests/page-replay.ts), one file each, by module id. A module's line loads its seed
// only when it is recorded, so a check that lists the seeds doesn't start their rigs. Add a file and a line here, then
// record it (templates/README.md, "Pictures of a module's page").
import type { ReplaySeed } from "../page-replay.ts";

export const SEEDS: Record<string, () => Promise<{ default: ReplaySeed }>> = {
  moderation: () => import("./moderation.ts"),
  giveaways: () => import("./giveaways.ts"),
  leveling: () => import("./leveling.ts"),
  trivia: () => import("./trivia.ts"),
};
