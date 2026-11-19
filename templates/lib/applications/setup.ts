// `apply post-panel` (Manage Server): posts the panel where it ran, and answers privately with the setup card that
// makes the rest take two minutes. With no review channel set, the bot makes a private #staff-applications that only
// the reviewers see (MAKE_REVIEW_CHANNEL). Whoever ran it goes on the ping list, and reviews until roles are picked.
import type { ChannelPermissions, CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { COLORS, channelMention, errorText, fitText, isBusy, type GeneralKey, type Timer } from "../core/index.ts";
import { roleRefusal } from "./builder.ts";
import { MAKE_REVIEW_CHANNEL } from "./config.ts";
import { COPY } from "./copy.ts";
import { keepPanel, panelMessage, panelVersion, refreshPanels } from "./panel.ts";
import { refuse, type Actor, type Result } from "./reviewers.ts";
import { postMissingCards } from "./send.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { getState, listPositions, savePosition, setPing, setState } from "./store.ts";
import { tell } from "./thread.ts";
import { box, button, inPlace, roleList, row, small, text } from "./views.ts";

/** What only the first setup card says: the channel was made just now (or couldn't be), and threads are closed here. */
type Notes = { made?: boolean; failed?: string; noThreads?: boolean };

export async function postPanel(event: CommandEvent, ctx: Ctx, core: AppsCore): Promise<void> {
  const result = await postPanelIn(ctx, core, event.guild!, event.user, event.channel);
  if (!result.ok) return tell(ctx, result.text);
  await ctx.reply(await setupCard(ctx, core, event.guild!, event.user.id, result.firstId, result));
}

export async function postPanelIn(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, channel: string):
  Promise<Result<{ made: boolean; noThreads: boolean; firstId?: string; failed?: string }>> {
  const settings = await core.settings(guild);
  const positions = await listPositions(ctx, guild);
  const panel = panelMessage(positions, settings);
  const posted = await core.post({ guild, channel, purpose: "panel" }, panel);
  if (!posted.ok) return refuse("discord", COPY.panelNotPosted(posted.text));
  await keepPanel(ctx, guild, channel, posted.id, panelVersion(panel));
  if (!(await getState(ctx, guild)).setup_by) await setState(ctx, guild, { setup_by: actor.id });
  await setPing(ctx, guild, actor.id, true);
  const notes: Notes = { noThreads: await threadsClosed(ctx, guild, channel) };
  if (!settings.reviewChannel && MAKE_REVIEW_CHANNEL) Object.assign(notes, await makeReviewChannel(ctx, core, guild, actor.id, settings));
  const first = positions.find(position => position.open && !position.removed && !position.giveRoles.length);
  return { ok: true, text: "", made: !!notes.made, noThreads: !!notes.noThreads, ...(notes.failed ? { failed: notes.failed } : {}), ...(first ? { firstId: first.id } : {}) };
}

/** Whether @everyone is denied Send Messages in Threads in the panel's channel (then nobody could answer). */
async function threadsClosed(ctx: Ctx, guild: string, channel: string): Promise<boolean> {
  try {
    return (await ctx.discord.getChannel(channel)).overwrites.some(entry => "role" in entry && entry.role === guild && entry.deny.includes("threads"));
  } catch {
    return false;
  }
}

/** A private #staff-applications for the reviewer roles (else the staff roles, else whoever ran the command). */
async function makeReviewChannel(ctx: Ctx, core: AppsCore, guild: string, user: string, settings: AppsSettings): Promise<Notes> {
  const roles = settings.reviewerRoles.length ? settings.reviewerRoles : await core.staffRoles(guild);
  try {
    const made = await ctx.discord.createChannel({ guild, name: "staff-applications", roles: roles.slice(0, 24), members: roles.length ? [] : [user] });
    await core.setSetting(guild, "reviewChannel", made.id);
    await setState(ctx, guild, { made_channel: made.id });
    await ctx.kv.set(reviewRolesKey(guild), roles.slice(0, 24));
    return { made: true };
  } catch (error) {
    return { failed: fitText(errorText(error), 200) };
  }
}

/**
 * The roles the review channel the bot made lets in, as it let them in (kept in the bot's kv, so no table changes): the
 * channel follows Reviewer roles from them. A bot made before this kept none: then the channel's own role overwrites
 * that let a role see it stand in for them.
 */
const reviewRolesKey = (guild: string) => `applications:review-roles:${guild}`;

/**
 * The review channel the bot made follows who reviews (Reviewer roles, else General's staff roles), as tickets' staff
 * channel follows Ticket staff: the new ones let in, the ones it let in that left taken out. A channel staff picked is
 * theirs to set. Only what Discord changed is kept as done, so a refused role is tried again at the next change; a busy
 * Discord throws (settingsChanged then leaves it to the `sync` timer).
 */
export async function syncReviewChannel(ctx: Ctx, core: AppsCore, guild: string): Promise<void> {
  const made = (await getState(ctx, guild)).made_channel, settings = await core.settings(guild);
  if (!made || settings.reviewChannel !== made) return;
  const target = settings.reviewerRoles.length ? settings.reviewerRoles : await core.staffRoles(guild);
  let had = await ctx.kv.get<string[]>(reviewRolesKey(guild));
  if (!had) {
    const channel = await ctx.discord.getChannel(made).catch(error => { if (isBusy(error)) throw error; return null; });
    had = (channel?.overwrites ?? []).flatMap(entry => ("role" in entry && entry.role !== guild && entry.allow.includes("view") ? [entry.role] : []));
  }
  const added = target.filter(role => !had!.includes(role)), removed = had.filter(role => !target.includes(role)), done: string[] = [];
  const changes: Array<[string, ChannelPermissions | null]> = [...added.map(role => [role, { allow: ["view", "send", "history"] }] as [string, ChannelPermissions]), ...removed.map(role => [role, null] as [string, null])];
  for (const [role, access] of changes) {
    try {
      await ctx.discord.setPermissions(made, { role }, access);
      done.push(role);
    } catch (error) {
      if (isBusy(error)) throw error;
      core.log(`review channel: ${errorText(error)}`);
    }
  }
  await ctx.kv.set(reviewRolesKey(guild), [...had.filter(role => !removed.includes(role) || !done.includes(role)), ...added.filter(role => done.includes(role))]);
}

/** The `sync` timer: the review channel follows who reviews, after a busy Discord. */
export const syncTimer = (timer: Timer, ctx: Ctx, core: AppsCore) => syncReviewChannel(ctx, core, timer.guild);

/** The setup card: where applications go, the first position's role, who reviews, and the builder's button. */
async function setupCard(ctx: Ctx, core: AppsCore, guild: string, user: string, positionId: string | undefined, notes: Notes = {}): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const position = positionId ? (await listPositions(ctx, guild)).find(found => found.id === positionId) : undefined;
  const channel = settings.reviewChannel ? channelMention(settings.reviewChannel) : "";
  const where = channel ? (notes.made ? COPY.reviewMade(channel) : COPY.reviewSet(channel)) : notes.failed ? COPY.reviewNotMade(notes.failed) : COPY.reviewNone;
  const noReviewers = !settings.reviewerRoles.length && !(await core.staffRoles(guild)).length;
  // Read after a pick may have changed Discord: a busy Discord here must not undo it, so the card then doesn't say it.
  const owner = noReviewers && (await ctx.discord.getServer(guild).then(found => found.owner, error => { if (isBusy(error)) return null; throw error; })) === user;
  const at = positionId ? `:${positionId}` : "";
  return box(COLORS.brand, [
    text(`## ${COPY.panelUp}`),
    text(where),
    !!notes.noThreads && text(COPY.noThreadSend),
    !!position && text(position.giveRoles.length ? COPY.gives(position.name, roleList(position.giveRoles)) : COPY.needsRole(position.name, position.questions.length)),
    !!position && row({ type: "roleSelect", customId: `applications:setup-role${at}`, placeholder: COPY.roleThatGives(position.name), min: 0, max: 3, defaults: position.giveRoles.slice(0, 3) }),
    noReviewers && text(COPY.onlyYou(owner)),
    (noReviewers || settings.reviewerRoles.length > 0) && row({ type: "roleSelect", customId: `applications:setup-reviewers${at}`, placeholder: COPY.whoReviews, min: 0, max: 5, defaults: settings.reviewerRoles.slice(0, 5) }),
    row({ type: "channelSelect", customId: `applications:setup-review${at}`, placeholder: COPY.reviewElsewhere, min: 0, max: 1, channelTypes: ["text"] }),
    row(button("applications:positions", COPY.changePositions)),
    small(COPY.othersPing),
  ], true);
}

/** A pick on the setup card (`applications:setup-role|setup-reviewers|setup-review[:{position}]`): applied at once. */
export async function setupPick(event: InteractionEvent, ctx: Ctx, core: AppsCore, action: string, positionId: string | undefined): Promise<void> {
  const guild = event.guild!;
  const values = event.values ?? [];
  if (action === "setup-role") {
    const position = (await listPositions(ctx, guild)).find(found => found.id === positionId);
    const refusal = await roleRefusal(ctx, core, guild, values, true);
    if (refusal || !position) return tell(ctx, refusal ?? COPY.gone);
    position.giveRoles = values;
    await savePosition(ctx, guild, position);
  } else if (action === "setup-reviewers") {
    // As /settings and the page check Reviewer roles: this server's, never @everyone or a bot's or an integration's.
    const check = await core.checkSettingIn(guild, "reviewerRoles", values);
    if (!check.ok) return tell(ctx, check.words);
    // Then as /settings and the page: the module's settingsChanged (the review channel follows, or its timer does).
    await core.setSetting(guild, "reviewerRoles", check.value as string[]);
    await settingsChanged(guild, ["reviewerRoles"], ctx, core);
  } else if (values[0]) {
    await core.setSetting(guild, "reviewChannel", values[0]);
    await postMissingCards(ctx, core, guild);
  }
  const card = await setupCard(ctx, core, guild, event.user.id, positionId);
  if (event.message) await ctx.discord.edit(event.message.id, inPlace(card));
  else await ctx.reply(card);
}

export async function settingsChanged(guild: string, changed: readonly (keyof AppsSettings | GeneralKey)[], ctx: Ctx, core: AppsCore): Promise<void> {
  if (changed.includes("reviewChannel")) await postMissingCards(ctx, core, guild);
  // Who reviews changed (Reviewer roles, or General's staff roles that stand in while there are none): the review channel
  // the bot made follows. The change is kept whatever happens here: a busy Discord leaves it to a timer a minute later.
  if (changed.includes("reviewerRoles") || changed.includes("core.staffRoles")) {
    await syncReviewChannel(ctx, core, guild).catch(async error => {
      if (!isBusy(error)) throw error;
      await core.timers.set({ guild, kind: "sync", key: guild, when: 60_000 });
    });
  }
  if (changed.some(key => key === "panelTitle" || key === "panelText" || key === "atOnce")) await refreshPanels(ctx, core, guild);
}
