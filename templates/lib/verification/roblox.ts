// What verification reads from the roblox module (seams.md, section 4): `check` for its gate and `account` for its
// cards. Roblox accounts are the roblox module's (camel's link page, ctx.roblox.linked): verification keeps none.
import type { Ctx } from "camel-bots";
import type { Apis } from "../core/index.ts";
import type { VerificationCore } from "./settings.ts";

/** The roblox module's api, as core's registry (events.ts) types it: null when it isn't in the bot. */
export function robloxApi(core: VerificationCore): Apis["roblox"] | null {
  return core.module("roblox");
}

/** One line about someone's Roblox account ("**builderman**, Sergeant in Ace Military"), or null when not linked. */
export async function robloxLine(core: VerificationCore, guild: string, user: string, line: (name: string, rank: string | null) => string): Promise<string | null> {
  const roblox = robloxApi(core);
  const account = roblox ? await roblox.account(guild, user) : null;
  if (!roblox || !account) return null;
  const group = account.inGroup && account.rankName ? await roblox.group(guild) : null;
  return line(account.name, group ? `${account.rankName} in ${group.name}` : null);
}

/** camel's Roblox link page, or null where ctx.roblox isn't set up (a test server). */
export async function linkUrl(ctx: Ctx): Promise<string | null> {
  try { return await ctx.roblox.linkUrl(); } catch { return null; }
}
