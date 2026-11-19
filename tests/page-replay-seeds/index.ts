// The seeds of the recorded pages (tests/page-replay.ts), by the recording's name: a module's id, or `<module>-<variant>`
// for another recording of it (web/src/api/mock/replay/<name>.json, `?mockPages=replay-<name>`). A line loads its seed
// only when it is recorded, so a check that lists the seeds doesn't start their rigs. Add a line (and its seed file),
// then record it (templates/README.md, "Pictures of a module's page").
import type { ReplaySeed } from "../page-replay.ts";

export const SEEDS: Record<string, () => Promise<ReplaySeed>> = {
  moderation: async () => (await import("./moderation.ts")).default,
  "moderation-empty": async () => (await import("./moderation.ts")).empty,
  streams: async () => (await import("./streams.ts")).default,
  "streams-empty": async () => (await import("./streams.ts")).empty,
  character: async () => (await import("./character.ts")).default,
  "character-empty": async () => (await import("./character.ts")).empty,
  "character-resting": async () => (await import("./character.ts")).resting,
  "character-capped": async () => (await import("./character.ts")).capped,
  "character-memory-off": async () => (await import("./character.ts")).memoryOff,
  dice: async () => (await import("./dice.ts")).default,
  "dice-empty": async () => (await import("./dice.ts")).empty,
  roblox: async () => (await import("./roblox.ts")).default,
  "roblox-empty": async () => (await import("./roblox.ts")).empty,
  "roblox-no-key": async () => (await import("./roblox.ts")).VARIANTS["no-key"]!,
  "roblox-not-checked": async () => (await import("./roblox.ts")).VARIANTS["not-checked"]!,
  "roblox-key-refused": async () => (await import("./roblox.ts")).VARIANTS["key-refused"]!,
  "roblox-paused": async () => (await import("./roblox.ts")).VARIANTS.paused!,
  "roblox-running": async () => (await import("./roblox.ts")).VARIANTS.running!,
  "roblox-not-set-up": async () => (await import("./roblox.ts")).VARIANTS["not-set-up"]!,
  "roblox-no-game": async () => (await import("./roblox.ts")).VARIANTS["no-game"]!,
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
