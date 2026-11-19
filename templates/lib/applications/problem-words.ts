// The page's words for the problem lines that name roles or members (problems.ts raises them), kept in the bot's kv,
// so the overview reads them with no Discord read. A leaf: the page's reads import it without problems.ts.
import type { Ctx } from "camel-bots";

export const ROLES_BACK = "roles-back";
export const wordsKey = (guild: string) => `applications:problem-words:${guild}`;

/** The page's words for the lines standing, by purpose. */
export const pageWords = async (ctx: Ctx, guild: string) => (await ctx.kv.get<Record<string, string>>(wordsKey(guild))) ?? {};
