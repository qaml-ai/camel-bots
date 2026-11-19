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
import { raise, raiseReviewAccess } from "./problems.ts";
import { postMissingCards } from "./send.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { getState, listPositions, savePosition, setPing, setState } from "./store.ts";
import { showAfterChange, tell } from "./thread.ts";
import { box, button, inPlace, roleList, row, small, text } from "./views.ts";

/** What only the first setup card says: the channel was made just now (or couldn't be), and threads are closed here. */
type Notes = { made?: boolean; failed?: string; noThreads?: boolean };

export async function postPanel(event: CommandEvent, ctx: Ctx, core: AppsCore): Promise<void> {
  const result = await postPanelIn(ctx, core, event.guild!, event.user, event.channel);
  if (!result.ok) return tell(ctx, result.text);
  // After the panel's post (and maybe a channel made): a failed answer must not undo them.
  await showAfterChange(ctx, core, async () => ctx.reply(await setupCard(ctx, core, event.guild!, event.user.id, result.firstId, result)));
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

/**
 * A private #staff-applications for the reviewer roles (else the staff roles, else whoever ran the command). The one the
 * bot made before takes reviews again (and still follows who reviews) only while it's as the bot left it (ruling 61):
 * @everyone denied View, and no role with View there that the bot didn't let in. Otherwise a new private one, as ever.
 */
async function makeReviewChannel(ctx: Ctx, core: AppsCore, guild: string, user: string, settings: AppsSettings): Promise<Notes> {
  const before = (await getState(ctx, guild)).made_channel;
  // The panel is posted already, so a busy Discord here makes nothing: the card asks for a channel.
  const channel = before ? await ctx.discord.getChannel(before).catch(error => (isBusy(error) ? null : undefined)) : undefined;
  if (channel === null) return {};
  const letIn = channel ? (await ctx.kv.get<string[]>(reviewRolesKey(guild))) ?? [] : [];
  const there = !!channel && channel.overwrites.some(entry => "role" in entry && entry.role === guild && entry.deny.includes("view"))
    && channel.overwrites.every(entry => !("role" in entry) || entry.role === guild || !entry.allow.includes("view") || letIn.includes(entry.role));
  if (there) {
    await core.setSetting(guild, "reviewChannel", before);
    await settingsChanged(guild, ["reviewChannel"], ctx, core);
    return {};
  }
  // Opened, reused or gone: no longer the bot's to follow.
  if (before) await forgetReviewChannel(ctx, core, guild);
  const roles = (settings.reviewerRoles.length ? settings.reviewerRoles : await core.staffRoles(guild)).slice(0, 24);
  try {
    const made = await ctx.discord.createChannel({ guild, name: "staff-applications", roles, members: roles.length ? [] : [user] });
    await core.setSetting(guild, "reviewChannel", made.id);
    await setState(ctx, guild, { made_channel: made.id });
    await ctx.kv.set(reviewRolesKey(guild), roles);
    return { made: true };
  } catch (error) {
    return { failed: fitText(errorText(error), 200) };
  }
}

/**
 * The roles the review channel the bot made may have let in (kept in the bot's kv, so no table changes): the channel
 * follows who reviews from them. A bot made before this kept none: see syncReviewChannel.
 */
const reviewRolesKey = (guild: string) => `applications:review-roles:${guild}`;
const GRANT: ChannelPermissions = { allow: ["view", "send", "history"] };
const channelGone = (error: unknown) => /Unknown Channel|\b10003\b|doesn't exist/i.test(errorText(error));
/** Discord says the role, or its overwrite, isn't there: nothing to let in or take out. */
const roleGone = (error: unknown) => /Unknown Role|\b10011\b|Unknown Overwrite|\b10009\b|role isn't in this server/i.test(errorText(error));
const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

/** Who reviews: Reviewer roles, else General's staff roles, as canReview reads them. */
export async function whoReviews(core: AppsCore, guild: string): Promise<string[]> {
  const { reviewerRoles } = await core.settings(guild);
  return reviewerRoles.length ? reviewerRoles : core.staffRoles(guild);
}

/**
 * The review channel the bot made follows who reviews, wherever reviews go now, as tickets' staff channel follows Ticket
 * staff: the new ones let in, the ones it let in that left taken out. A channel staff picked is theirs to set.
 * - Every role this sync may let in is on record before Discord changes, so a sync cut short forgets none; only a whole
 *   sync records exactly who is in. A busy Discord throws: settingsChanged leaves it to the `sync` timer, which lets in
 *   every role wanted again (a sync cut short may have recorded some it never reached).
 * - A refusal is a problem line on the page and in /settings, cleared by the next whole sync without one.
 * - A channel made before this update has no record: it starts from who reviewed before the change (`before`, else
 *   today's) of the roles that see it, so a role a manager let in by hand stays.
 * - A deleted channel is forgotten (post-panel may make another).
 */
export async function syncReviewChannel(ctx: Ctx, core: AppsCore, guild: string, options: { before?: readonly string[]; full?: boolean } = {}): Promise<void> {
  const made = (await getState(ctx, guild)).made_channel;
  if (!made) return;
  const key = reviewRolesKey(guild), wanted = await whoReviews(core, guild);
  let had = await ctx.kv.get<string[]>(key);
  if (!had) {
    const before = options.before ?? wanted;
    try {
      const seeing = (await ctx.discord.getChannel(made)).overwrites.flatMap(entry => ("role" in entry && entry.role !== guild && entry.allow.includes("view") ? [{ role: entry.role, allow: entry.allow, deny: entry.deny }] : []));
      // Who reviewed before, of the roles that see it; unknown (/settings), the roles let in as the bot lets them in.
      had = options.before ? before.filter(role => seeing.some(entry => entry.role === role))
        : seeing.filter(entry => !entry.deny.length && GRANT.allow!.every(permission => entry.allow.includes(permission))).map(entry => entry.role);
    } catch (error) {
      if (isBusy(error)) {
        await ctx.kv.set(key, union(before, wanted));
        throw error;
      }
      if (channelGone(error)) return forgetReviewChannel(ctx, core, guild);
      had = [...before];
    }
  }
  const was = had;
  await ctx.kv.set(key, union(was, wanted));
  const now = new Set(was), notIn: string[] = [], stillIn: string[] = [];
  // true: done; false: refused (said on the page); "gone": the channel was deleted.
  const change = async (role: string, access: ChannelPermissions | null): Promise<boolean | "gone"> => {
    try {
      await ctx.discord.setPermissions(made, { role }, access);
      return true;
    } catch (error) {
      if (isBusy(error)) throw error;
      if (channelGone(error)) return "gone";
      if (roleGone(error)) return !access;
      core.log(`review channel: ${errorText(error)}`);
      (access ? notIn : stillIn).push(role);
      return false;
    }
  };
  for (const role of options.full ? wanted : wanted.filter(role => !was.includes(role))) {
    const done = await change(role, GRANT);
    if (done === "gone") return forgetReviewChannel(ctx, core, guild);
    if (done) now.add(role);
  }
  for (const role of was.filter(role => !wanted.includes(role))) {
    const done = await change(role, null);
    if (done === "gone") return forgetReviewChannel(ctx, core, guild);
    if (done) now.delete(role);
  }
  await ctx.kv.set(key, [...now]);
  await raiseReviewAccess(ctx, core, guild, channelMention(made), notIn, stillIn);
}

/**
 * /settings' Recheck on the review channel's line (ruling 63): the sync again, whole. Core cleared the line first, so it
 * comes back while Discord still refuses or is busy (then from the record, and the `sync` timer follows).
 */
export async function recheckReviewChannel(ctx: Ctx, core: AppsCore, guild: string): Promise<string> {
  try {
    await syncReviewChannel(ctx, core, guild, { full: true });
  } catch (error) {
    if (!isBusy(error)) throw error;
    await core.timers.set({ guild, kind: "sync", key: guild, when: 60_000 });
    const made = (await getState(ctx, guild)).made_channel;
    const had = (await ctx.kv.get<string[]>(reviewRolesKey(guild))) ?? [], wanted = await whoReviews(core, guild);
    await raiseReviewAccess(ctx, core, guild, channelMention(made), wanted.filter(role => !had.includes(role)), had.filter(role => !wanted.includes(role)));
    return COPY.reviewAccessBusy;
  }
  return (await core.problems(guild)).some(problem => problem.purpose === "review-access") ? COPY.reviewAccessStill : COPY.reviewAccessFixed;
}

async function forgetReviewChannel(ctx: Ctx, core: AppsCore, guild: string): Promise<void> {
  await setState(ctx, guild, { made_channel: "" });
  await ctx.kv.delete(reviewRolesKey(guild));
  await raise(ctx, core, guild, "review-access", null);
}

/** The `sync` timer: the review channel follows who reviews after a busy Discord, every role wanted let in again. */
export const syncTimer = (timer: Timer, ctx: Ctx, core: AppsCore) => syncReviewChannel(ctx, core, timer.guild, { full: true });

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
    const before = await whoReviews(core, guild);
    await core.setSetting(guild, "reviewerRoles", check.value as string[]);
    await settingsChanged(guild, ["reviewerRoles"], ctx, core, before);
  } else if (values[0]) {
    const before = await whoReviews(core, guild);
    await core.setSetting(guild, "reviewChannel", values[0]);
    await settingsChanged(guild, ["reviewChannel"], ctx, core, before);
  }
  // A pick may have changed Discord: a failed redraw must not undo it.
  await showAfterChange(ctx, core, async () => {
    const card = await setupCard(ctx, core, guild, event.user.id, positionId);
    await (event.message ? ctx.discord.edit(event.message.id, inPlace(card)) : ctx.reply(card));
  });
}

/**
 * A setting changed (`before`: who reviewed before it, when the caller knows). Who reviews (Reviewer roles, or General's
 * staff roles that stand in while there are none) or the review channel changed: the review channel the bot made
 * follows, wherever reviews go. The change is kept whatever happens here: a busy Discord leaves it to a timer.
 */
export async function settingsChanged(guild: string, changed: readonly (keyof AppsSettings | GeneralKey)[], ctx: Ctx, core: AppsCore, before?: readonly string[]): Promise<void> {
  if (changed.includes("reviewChannel")) await postMissingCards(ctx, core, guild);
  if (changed.some(key => key === "reviewerRoles" || key === "core.staffRoles" || key === "reviewChannel")) {
    await syncReviewChannel(ctx, core, guild, before ? { before } : {}).catch(async error => {
      if (!isBusy(error)) throw error;
      await core.timers.set({ guild, kind: "sync", key: guild, when: 60_000 });
    });
  }
  if (changed.some(key => key === "panelTitle" || key === "panelText" || key === "atOnce")) await refreshPanels(ctx, core, guild);
}
