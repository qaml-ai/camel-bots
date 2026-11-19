// Staff hear about applications by name: the ping list (whoever posts the panel is on it from the start; anyone who
// reviews presses Ping me for new ones on a card or on records), the optional Ping a role setting, and one reminder
// when an application waits Remind reviewers after (3 days) with nobody deciding.
import type { Ctx, InteractionEvent } from "camel-bots";
import type { Timer } from "../core/index.ts";
import { DEFAULT_PINGS, PING_MAX } from "./config.ts";
import { COPY, inWords } from "./copy.ts";
import { canReview, canReviewAny, refuse, type Actor, type Result } from "./reviewers.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { getApp, listPings, listPositions, saveApp, setPing } from "./store.ts";
import { tell } from "./thread.ts";
import { linkButton, mentionsOf, messageLink, row, safe } from "./views.ts";

/** Who a new card pings: up to PING_MAX on the list who review its position, DEFAULT_PINGS, and the Ping a role. */
export async function pingTargets(ctx: Ctx, core: AppsCore, guild: string, positionRoles: readonly string[], settings: AppsSettings): Promise<string[]> {
  const pinged: string[] = [];
  for (const user of new Set([...DEFAULT_PINGS, ...(await listPings(ctx, guild))])) {
    if (pinged.length >= PING_MAX) break;
    // Someone who can no longer review is skipped (they stay on the list).
    if (DEFAULT_PINGS.includes(user) || (await canReview(ctx, core, guild, user, positionRoles))) pinged.push(user);
  }
  if (settings.pingRole) pinged.push(`&${settings.pingRole}`);
  return pinged;
}

/** Ping me for new ones / Stop pinging me (`applications:pings`): the presser's own place on the list. */
export async function setPings(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, on?: boolean): Promise<Result<{ on: boolean }>> {
  if (!(await canReviewAny(ctx, core, guild, actor.id))) return refuse("reviewer", COPY.notReviewer);
  on = await setPing(ctx, guild, actor.id, on ?? !(await listPings(ctx, guild)).includes(actor.id));
  return { ok: true, text: on ? COPY.pingOn : COPY.pingOff, on };
}

export async function pingsClick(event: InteractionEvent, ctx: Ctx, core: AppsCore): Promise<void> {
  const result = await setPings(ctx, core, event.guild!, event.user);
  await tell(ctx, result.text);
}

/** The one reminder (`remind` timer), under the card, while it still waits. */
export async function remindTimer(timer: Timer, ctx: Ctx, core: AppsCore): Promise<void> {
  const app = await getApp(ctx, timer.guild, Number(timer.key));
  if (app?.status !== "waiting" || app.reminded || !app.review_channel) return;
  await saveApp(ctx, app, { reminded: 1 });
  const settings = await core.settings(app.guild_id);
  const position = (await listPositions(ctx, app.guild_id)).find(found => found.id === app.position_id);
  const pinged = await pingTargets(ctx, core, app.guild_id, position?.reviewerRoles ?? [], settings);
  const card = app.review_message_id ? [row(linkButton(messageLink(app.guild_id, app.review_channel, app.review_message_id), COPY.openIt))] : [];
  await core.post({ guild: app.guild_id, channel: app.review_channel, purpose: "remind" }, {
    content: COPY.reminder(safe(app.user_name), safe(app.position_name), inWords(timer.due - (app.sent_at ?? timer.due)), mentionsOf(pinged)), components: card,
  });
}
