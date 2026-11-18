// The seeds of the recorded pages (tests/page-replay.ts), by the recording's name: a module's id, or `<module>-<variant>`
// for another recording of it (web/src/api/mock/replay/<name>.json, `?mockPages=replay-<name>`). A line loads its seed
// only when it is recorded, so a check that lists the seeds doesn't start their rigs. Add a line (and its seed file),
// then record it (templates/README.md, "Pictures of a module's page").
import type { ReplaySeed } from "../page-replay.ts";

export const SEEDS: Record<string, () => Promise<ReplaySeed>> = {
  moderation: async () => (await import("./moderation.ts")).default,
  "moderation-empty": async () => (await import("./moderation.ts")).empty,
  character: async () => (await import("./character.ts")).default,
  "character-empty": async () => (await import("./character.ts")).empty,
  "character-resting": async () => (await import("./character.ts")).resting,
  "character-capped": async () => (await import("./character.ts")).capped,
  "character-memory-off": async () => (await import("./character.ts")).memoryOff,
};
