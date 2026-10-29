// What verification reads from the roblox module (seams.md, section 4): `check` for its gate and `account` for its
// cards. Roblox accounts are the roblox module's (camel's link page, ctx.roblox.linked): verification keeps none.
import type { Ctx } from "camel-bots";
import type { VerificationCore } from "./settings.ts";

export interface RobloxAccount { id: number; name: string; displayName: string; inGroup: boolean; rank: number | null; rankName: string | null }
export type RobloxCheck =
  | { ok: true; account: RobloxAccount }
  | { ok: false; why: "unlinked" | "young" | "group" | "banned" | "shared" | "busy"; text: string; staffText: string };

/** The roblox module's api, as seams.md section 4 gives it (the part verification reads). */
export interface RobloxReads {
  account(guild: string, user: string, options?: { live?: boolean }): Promise<RobloxAccount | null>;
  check(guild: string, user: string): Promise<RobloxCheck>;
  group(guild: string): Promise<{ id: number; name: string; url: string } | null>;
}

/**
 * `core.module("roblox")`: the roblox module's api, or null when it isn't in the bot. lib/core/events.ts types each
 * module's api; until roblox's lines are there, it is read with the shape above.
 */
export function robloxApi(core: VerificationCore): RobloxReads | null {
  return (core as unknown as { module(id: string): RobloxReads | null }).module("roblox");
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
