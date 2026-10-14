import { z } from "zod";

/**
 * The Me schema of production's pages before Get help (web/src/api/types.ts at 8654006, copied as it was): a page
 * loaded then reads every /api/me answer with it until it is reloaded. Kept as it was, for me-compat.test.ts and
 * openapi-check.ts; never update it to match the app. (The node's tests have the same copy:
 * tests/fixtures/web-8654006-me.ts.)
 */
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
