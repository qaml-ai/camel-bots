// The seeds of the recorded pages (tests/page-replay.ts), by the recording's name: a module's id, or `<module>-<variant>`
// for another recording of it (web/src/api/mock/replay/<name>.json, `?mockPages=replay-<name>`). A line loads its seed
// only when it is recorded, so a check that lists the seeds doesn't start their rigs. Add a line (and its seed file),
// then record it (templates/README.md, "Pictures of a module's page").
import type { ReplaySeed } from "../page-replay.ts";

export const SEEDS: Record<string, () => Promise<ReplaySeed>> = {
  moderation: async () => (await import("./moderation.ts")).default,
  "moderation-empty": async () => (await import("./moderation.ts")).empty,
  economy: async () => (await import("./economy.ts")).default,
  giveaways: async () => (await import("./giveaways.ts")).default,
  leveling: async () => (await import("./leveling.ts")).default,
  trivia: async () => (await import("./trivia.ts")).default,
  welcome: async () => (await import("./welcome.ts")).default,
  "welcome-empty": async () => (await import("./welcome.ts")).empty,
  announce: async () => (await import("./announce.ts")).default,
  "announce-empty": async () => (await import("./announce.ts")).empty,
  counting: async () => (await import("./counting.ts")).default,
  "counting-empty": async () => (await import("./counting.ts")).empty,
  events: async () => (await import("./events.ts")).default,
  "events-empty": async () => (await import("./events.ts")).empty,
  voice: async () => (await import("./voice.ts")).default,
  "voice-empty": async () => (await import("./voice.ts")).empty,
};
