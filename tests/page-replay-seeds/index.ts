// The seeds of the recorded pages (tests/page-replay.ts), by the recording's name: a module's id, or `<module>-<variant>`
// for another recording of it (web/src/api/mock/replay/<name>.json, `?mockPages=replay-<name>`). A line loads its seed
// only when it is recorded, so a check that lists the seeds doesn't start their rigs. Add a line (and its seed file),
// then record it (templates/README.md, "Pictures of a module's page").
import type { ReplaySeed } from "../page-replay.ts";

export const SEEDS: Record<string, () => Promise<ReplaySeed>> = {
  moderation: async () => (await import("./moderation.ts")).default,
  "moderation-empty": async () => (await import("./moderation.ts")).empty,
  applications: async () => (await import("./applications.ts")).default,
  "applications-empty": async () => (await import("./applications.ts")).empty,
  "applications-quiet": async () => (await import("./applications.ts")).quiet,
  "applications-manager": async () => (await import("./applications.ts")).manager,
  helpdesk: async () => (await import("./helpdesk.ts")).default,
  "helpdesk-empty": async () => (await import("./helpdesk.ts")).empty,
  "helpdesk-down": async () => (await import("./helpdesk.ts")).down,
  "helpdesk-setup": async () => (await import("./helpdesk.ts")).setup,
  logs: async () => (await import("./logs.ts")).default,
  "logs-empty": async () => (await import("./logs.ts")).empty,
  "logs-unset": async () => (await import("./logs.ts")).unset,
  "logs-moderation": async () => (await import("./logs.ts")).moderation,
  tickets: async () => (await import("./tickets.ts")).default,
  "tickets-empty": async () => (await import("./tickets.ts")).empty,
  "tickets-claimed": async () => (await import("./tickets.ts")).claimed,
  "tickets-quiet": async () => (await import("./tickets.ts")).quiet,
  verification: async () => (await import("./verification.ts")).default,
  "verification-empty": async () => (await import("./verification.ts")).empty,
  "verification-raid": async () => (await import("./verification.ts")).raid,
  "verification-unset": async () => (await import("./verification.ts")).unset,
};
