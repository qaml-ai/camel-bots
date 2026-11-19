// Two of the module's problem lines name roles or members: the review channel the bot made (`review-access`) and the
// roles a Reopen couldn't change back (`roles-back`). Each is raised where Discord's names are at hand (an event, a timer,
// a page method), and its page words are kept in the bot's kv, so the overview reads them and makes no Discord read.
import type { Ctx } from "camel-bots";
import { joinList, userMention } from "../core/index.ts";
import { COPY, PAGE } from "./copy.ts";
import { clean, roleNames } from "./dashboard-reads.ts";
import { ROLES_BACK, pageWords, wordsKey } from "./problem-words.ts";
import type { AppsCore } from "./settings.ts";
import { roleList } from "./views.ts";

export { ROLES_BACK };

/** Raise a problem (`text` for /settings, `page` its words on the page), or clear it with null. */
export async function raise(ctx: Ctx, core: AppsCore, guild: string, purpose: string, text: string | null, page = ""): Promise<void> {
  await core.problem(guild, purpose, text);
  const words = await pageWords(ctx, guild);
  if (text && page ? words[purpose] === page : !(purpose in words)) return;
  if (text && page) words[purpose] = page;
  else delete words[purpose];
  await ctx.kv.set(wordsKey(guild), words);
}

/** The review channel's line: the roles that review but can't see it, and those let in that don't review any more. */
export async function raiseReviewAccess(ctx: Ctx, core: AppsCore, guild: string, channel: string, notIn: readonly string[], stillIn: readonly string[]): Promise<void> {
  if (!notIn.length && !stillIn.length) return raise(ctx, core, guild, "review-access", null);
  const names = roleNames(ctx, guild);
  await raise(ctx, core, guild, "review-access", COPY.reviewAccess(channel, roleList(notIn), roleList(stillIn)),
    PAGE.problem.reviewAccess(await names.list(notIn), await names.list(stillIn)));
}

/** How many members the roles-back line names before "and N more". */
const NAMED = 3;
// Applications holding roles a Reopen couldn't change back: not accepted with roles still on record, or accepted again
// with ones the position doesn't give now (outcome.kept). Newest first.
const KEPT_SQL = "select user_id, user_name, status, given_roles, taken_roles, outcome from applications_apps where guild_id = ? and ((status != 'accepted' and (given_roles != '[]' or taken_roles != '[]')) or (status = 'accepted' and json_array_length(json_extract(outcome, '$.kept')) > 0)) order by updated_at desc";

/** The one roles-back line for the module, from the applications themselves: raised again, or cleared when none. */
export async function refreshRolesBack(ctx: Ctx, core: AppsCore, guild: string): Promise<void> {
  const rows = await ctx.sql.query<{ user_id: string; user_name: string; status: string; given_roles: string; taken_roles: string; outcome: string }>(KEPT_SQL, guild);
  if (!rows.length) return raise(ctx, core, guild, ROLES_BACK, null);
  const names = roleNames(ctx, guild), name = (row: { user_name: string }) => clean(row.user_name) || PAGE.someone;
  if (rows.length === 1) {
    const row = rows[0]!;
    const kept: string[] = row.status === "accepted" ? (JSON.parse(row.outcome) as { kept?: string[] }).kept ?? [] : JSON.parse(row.given_roles);
    const notBack: string[] = row.status === "accepted" ? [] : JSON.parse(row.taken_roles);
    const all = [...kept, ...notBack];
    return raise(ctx, core, guild, ROLES_BACK, COPY.reopenRolesProblem(userMention(row.user_id), roleList(kept), roleList(notBack), roleList(all)),
      PAGE.problem.reopenRoles(name(row), await names.list(kept), await names.list(notBack), await names.list(all)));
  }
  const more = Math.max(0, rows.length - NAMED), shown = rows.slice(0, NAMED);
  const list = (items: string[]) => (more ? items.join(", ") : joinList(items));
  await raise(ctx, core, guild, ROLES_BACK, COPY.reopenRolesMany(list(shown.map(row => userMention(row.user_id))), more),
    PAGE.problem.reopenRolesMany(list(shown.map(name)), more));
}
