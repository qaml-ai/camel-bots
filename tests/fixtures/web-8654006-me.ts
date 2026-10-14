// The web app's Me schema as production's pages have it (web/src/api/types.ts at 8654006, copied as it was): a page
// loaded before Get help reads every /api/me answer with it. Kept as it was, to check the node still answers what it
// reads (tests/me-compat.test.ts); never update it to match the app.
import { z } from "zod";

export const meSchema = z.object({
  id: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable().optional(),
  /** The verified email Discord gave at sign-in: where offline notices go, besides a DM. */
  email: z.string().nullable().optional(),
  /** Whether they're told when a bot of theirs has a problem (its own app offline, Missing Permissions); named for going offline only. */
  notifyOffline: z.boolean().optional(),
  /** On the camelBots team (OPS_MCP_USERS): the /ops dashboard is theirs. */
  ops: z.boolean().optional(),
});
export type Me = z.infer<typeof meSchema>;
