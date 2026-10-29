// Who may apply for what, checked before anyone types a word, in this order: the first that fails is the answer.
// A minimum level (leveling's levelOf through core.module) or a Roblox link would be one more check here.
import type { Ctx } from "camel-bots";
import { channelMention, hasAnyRole, roleMention } from "../core/index.ts";
import { APPLY_COOLDOWN, DAY, MAX_DRAFTS, RESTART_WAIT } from "./config.ts";
import { COPY } from "./copy.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { countDrafts, type App, type Position } from "./store.ts";
import { createdAt, roleList } from "./views.ts";

/** Why `user` can't apply for `position` now (what they're told), or null when they can. */
export async function whyNot(ctx: Ctx, core: AppsCore, guild: string, user: string, position: Position | undefined, apps: App[], settings: AppsSettings): Promise<string | null> {
  if (!position || position.removed) return COPY.notOffered;
  const name = position.name;
  if (!position.open) return COPY.closedFor(name);
  const member = await core.member(guild, user);
  const roles = member?.roles ?? [];
  if (hasAnyRole(roles, settings.blockedRoles)) return COPY.blocked;
  const held = position.giveRoles.find(role => roles.includes(role));
  if (held) return COPY.hasRole(roleMention(held));
  if (position.requiredRoles.length && !hasAnyRole(roles, position.requiredRoles)) return COPY.needRoles(name, roleList(position.requiredRoles));
  const now = Date.now();
  // Account age comes from the user's id (free); time in the server from fetchMember.
  const oldEnough = createdAt(user) + position.minAccountDays * DAY;
  if (oldEnough > now) return COPY.accountNew(name, oldEnough);
  const hereEnough = (member?.joinedAt ?? 0) + position.minMemberDays * DAY;
  if (position.minMemberDays && hereEnough > now) return COPY.joinedRecently(name, hereEnough);
  const draft = apps.find(app => app.status === "drafting");
  if (draft) return COPY.draftOpen(channelMention(draft.thread_id));
  const sent = apps.filter(app => app.status === "waiting" || app.status === "interview");
  if (settings.atOnce === "one" && sent[0]) return COPY.withStaff(sent[0].position_name);
  if (sent.some(app => app.position_id === position.id)) return COPY.withStaffSame(name);
  // The newest no for this position decides: the usual wait, now, or never.
  const no = apps.find(app => app.position_id === position.id && app.status === "denied");
  if (no && no.reapply_at === null && (no.decided_at ?? 0) + settings.reapplyWait > now) return COPY.waitAfterNo(name, (no.decided_at ?? 0) + settings.reapplyWait);
  if (no?.reapply_at === -1) return COPY.closedForYou(name);
  const ended = apps.find(app => (app.status === "cancelled" || app.status === "withdrawn") && (app.decided_at ?? 0) + RESTART_WAIT > now);
  if (ended) return COPY.restartWait((ended.decided_at ?? 0) + RESTART_WAIT);
  if ((await countDrafts(ctx, guild)) >= MAX_DRAFTS) return COPY.busy;
  if (await core.raid.get(guild)) return COPY.raid;
  const wait = await core.cooldown(guild, user, "apply", APPLY_COOLDOWN);
  if (wait) return COPY.cooldown(Math.ceil(wait / 1000));
  return null;
}
