// `apply records` (reviewers, checked here): a member's applications, or what's waiting and the team's numbers, with
// Post them again for cards the review channel refused and Delete records (staff). `apply status` (anyone): your own.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { COLORS, channelMention, pager, userMention } from "../core/index.ts";
import { DAY } from "./config.ts";
import { COPY, inWords } from "./copy.ts";
import { canReview, canReviewAny, refuse, reviewState, type Actor, type Result } from "./reviewers.ts";
import { pageWords } from "./problem-words.ts";
import { ROLES_BACK, raise, refreshRolesBack } from "./problems.ts";
import { postMissingCards } from "./send.ts";
import type { AppsCore } from "./settings.ts";
import { appsOf, forgetMember, getApp, listAnswers, listNotes, listPanels, listPings, listPositions, listVotes, sentSince, waitingApps, type App } from "./store.ts";
import { tell } from "./thread.ts";
import { answerPages, box, button, fullAnswers, inPlace, messageLink, quote, row, safe, small, text, titleOf } from "./views.ts";

const PAGE = 10;
const titleOfApp = (app: App) => titleOf({ emoji: app.emoji, name: app.position_name });
const cardLink = (app: App, words: string) => (app.review_message_id ? `[${words}](${messageLink(app.guild_id, app.review_channel, app.review_message_id)})` : words);

/** One line of a member's records. */
function recordLine(app: App, wait: number): string {
  let outcome = COPY.outcomes[app.status] ?? app.status;
  if (app.status === "waiting") outcome = cardLink(app, outcome);
  if (app.status === "accepted" || app.status === "denied") {
    outcome = COPY.outcomeBy(COPY.outcomes[app.status]!, userMention(app.decided_by), app.decided_at ?? 0);
    if (app.reason) outcome += ` · "${safe(app.reason)}"`;
    if (app.status === "denied" && app.reapply_at === null && (app.decided_at ?? 0) + wait > Date.now()) outcome += COPY.canApplyAgain((app.decided_at ?? 0) + wait);
  }
  return COPY.recordLine(titleOfApp(app), app.number, outcome);
}

async function memberPage(ctx: Ctx, core: AppsCore, guild: string, user: string, viewer: string, fallbackName: string, page: number): Promise<LayoutMessage> {
  // Only the positions they review: an Event team's reviewer doesn't see Admin applications, answers and notes.
  const all = (await appsOf(ctx, guild, user)).filter(app => app.sent_at);
  const positions = await listPositions(ctx, guild);
  const reviewed = new Map<string, boolean>();
  const apps: App[] = [];
  for (const app of all) {
    if (!reviewed.has(app.position_id)) {
      const position = positions.find(found => found.id === app.position_id);
      reviewed.set(app.position_id, await canReview(ctx, core, guild, viewer, position?.reviewerRoles ?? []));
    }
    if (reviewed.get(app.position_id)) apps.push(app);
  }
  const settings = await core.settings(guild);
  const name = safe(apps[0]?.user_name ?? fallbackName);
  const pages = Math.max(1, Math.ceil(apps.length / PAGE));
  const at = Math.min(page, pages - 1);
  const shown = apps.slice(at * PAGE, at * PAGE + PAGE);
  return box(COLORS.brand, [
    text(`## ${COPY.recordsOf(name)}`),
    text(shown.map(app => recordLine(app, settings.reapplyWait)).join("\n") || COPY.noRecords),
    small(COPY.keptFor(inWords(settings.keepAnswers))),
    !!shown.length && row({ type: "select", customId: "applications:rec-open", placeholder: COPY.openOne, options: shown.map(app => ({ label: `${titleOfApp(app)} · #${app.number}`.slice(0, 100), value: String(app.number) })) }),
    pager(`applications:rec:${user}`, at, pages),
    !!apps.length && row(button(`applications:rec-del:${user}`, COPY.deleteRecords(name), "danger")),
  ], true);
}

async function overviewPage(ctx: Ctx, core: AppsCore, guild: string, viewer: string, days: number): Promise<LayoutMessage> {
  const now = Date.now();
  const waiting = await waitingApps(ctx, guild);
  const lines = waiting.slice(0, 10).map(app => COPY.waitingLine(cardLink(app, titleOfApp(app)), userMention(app.user_id), inWords(now - (app.sent_at ?? now))));
  const counts = await sentSince(ctx, guild, now - days * DAY);
  const total = (status?: string, position?: string) => counts.filter(row => (!status || row.status === status) && (!position || row.position_id === position)).reduce((sum, row) => sum + row.n, 0);
  const positions = (await listPositions(ctx, guild)).filter(position => !position.removed);
  const noCard = waiting.filter(app => !app.review_message_id).length;
  const pinged = (await listPings(ctx, guild)).includes(viewer);
  return box(COLORS.brand, [
    text(`## ${COPY.applicationsTitle}`),
    text(`### ${COPY.waitingTitle}\n${lines.join("\n") || COPY.nothingWaiting}`),
    text(COPY.lastDays(days, total(), total("accepted"), total("denied"), total("withdrawn"))),
    positions.length >= 2 && text(`### ${COPY.byPosition}\n${positions.map(position => COPY.positionCounts(titleOf(position), total(undefined, position.id), total("accepted", position.id), waiting.filter(app => app.position_id === position.id).length)).join("\n")}`),
    row(
      button("applications:stats:30", COPY.days30), button("applications:stats:90", COPY.days90), button("applications:stats:365", COPY.aYear),
      button("applications:pings", pinged ? COPY.stopPinging : COPY.pingMe),
    ),
    noCard > 0 && text(COPY.noCards(noCard)),
    noCard > 0 && row(button("applications:repost", COPY.postAgain, "primary")),
  ], true);
}

export async function recordsCommand(event: CommandEvent, ctx: Ctx, core: AppsCore): Promise<void> {
  const guild = event.guild!;
  if (!(await canReviewAny(ctx, core, guild, event.user.id))) return tell(ctx, COPY.onlyReviewers);
  const member = typeof event.options.member === "string" ? event.options.member : null;
  await ctx.reply(member ? await memberPage(ctx, core, guild, member, event.user.id, event.resolved?.users?.[member]?.name ?? "That member", 0) : await overviewPage(ctx, core, guild, event.user.id, 30));
}

/** Records' buttons: pages, Open one, the numbers' days, Post them again, Delete records and its asking step. */
export async function recordsClick(event: InteractionEvent, ctx: Ctx, core: AppsCore, action: string, args: string[]): Promise<void> {
  const guild = event.guild!;
  const edit = async (page: LayoutMessage): Promise<void> => {
    if (event.message) await ctx.discord.edit(event.message.id, inPlace(page));
    else await ctx.reply(page);
  };
  const user = args[0] ?? "";
  if (action === "repost") return tell(ctx, (await repostCards(ctx, core, guild, event.user)).text);
  if (action === "rec-del-yes") {
    const result = await forgetRecords(ctx, core, guild, event.user, user);
    if (!result.ok) return tell(ctx, result.text);
    return edit(box(COLORS.muted, [text(result.text)], true));
  }
  if (!(await canReviewAny(ctx, core, guild, event.user.id))) return tell(ctx, COPY.onlyReviewers);
  if (action === "rec") return edit(await memberPage(ctx, core, guild, user, event.user.id, "That member", Number(args[1]) || 0));
  if (action === "stats") return edit(await overviewPage(ctx, core, guild, event.user.id, Number(args[0]) || 30));
  if (action === "rec-open") {
    const app = await getApp(ctx, guild, Number(event.values?.[0]));
    if (!app) return tell(ctx, COPY.gone);
    const position = (await listPositions(ctx, guild)).find(found => found.id === app.position_id);
    const state = await reviewState(ctx, core, guild, event.user.id, position?.reviewerRoles ?? []);
    if (state !== "ok") return tell(ctx, state === "timedOut" ? COPY.timedOut : COPY.notReviewer);
    await ctx.reply(fullAnswers(app, answerPages(app, await listAnswers(ctx, guild, app.number)), 0, await reviewLines(ctx, app)));
    return;
  }
  // Delete records needs the staff roles or the owner, not only a position's reviewer role.
  if (!(await core.isStaff(guild, event.user.id))) return tell(ctx, COPY.onlyStaffDelete);
  const apps = await appsOf(ctx, guild, user);
  const name = safe(apps[0]?.user_name ?? "That member");
  if (action === "rec-del") {
    return edit(box(COLORS.bad, [text(COPY.deleteAsk(name)), row(button(`applications:rec-del-yes:${user}`, COPY.remove, "danger"), button(`applications:rec:${user}:0`, COPY.keep))], true));
  }
}

export async function repostCards(ctx: Ctx, core: AppsCore, guild: string, actor: Actor): Promise<Result<{ posted: number }>> {
  if (!(await canReviewAny(ctx, core, guild, actor.id))) return refuse("reviewer", COPY.onlyReviewers);
  // Posting is acting: never while timed out, on `/apply records`' Post again as on the page.
  if (((await core.member(guild, actor.id))?.timedOutUntil ?? 0) > Date.now()) return refuse("timedOut", COPY.timedOut);
  const [missing] = await ctx.sql.query("select number from applications_apps where guild_id = ? and status in ('waiting', 'interview') and review_message_id = '' limit 1", guild);
  if (!missing) return refuse("nothing", COPY.postedAgain(0));
  const posted = await postMissingCards(ctx, core, guild);
  return { ok: true, text: COPY.postedAgain(posted), posted };
}

/** Delete records (the card's and the page's): staff, not timed out, never their own. Bounded however many there are. */
export async function forgetRecords(ctx: Ctx, core: AppsCore, guild: string, actor: Actor, member: string): Promise<Result<{ count: number; name: string }>> {
  if (member === actor.id) return refuse("own", COPY.ownRecords);
  if (!(await canReviewAny(ctx, core, guild, actor.id))) return refuse("reviewer", COPY.onlyReviewers);
  if (!(await core.isStaff(guild, actor.id))) return refuse("staff", COPY.onlyStaffDelete);
  if (((await core.member(guild, actor.id))?.timedOutUntil ?? 0) > Date.now()) return refuse("timedOut", COPY.timedOut);
  const apps = await forgetMember(ctx, guild, member);
  // Only unfinished ones have timers; a timer left behind finds nothing and stops.
  for (const app of apps.filter(app => ["drafting", "waiting", "interview"].includes(app.status))) {
    if (core.callsLeft() < 150) break;
    for (const kind of ["draft", "remind"]) await core.timers.cancel({ guild, kind, key: String(app.number) });
  }
  // One queue add each: core writes many jobs in a statement.
  await core.queue.add(guild, "drop-thread", apps.filter(app => app.thread_id).map(app => ({ number: app.number, thread: app.thread_id })), "delete");
  await core.queue.add(guild, "drop-card", apps.filter(app => app.review_message_id).map(app => ({ number: app.number, channel: app.review_channel, message: app.review_message_id })), "delete");
  // Their applications are gone, so the roles-back line no longer names them (ruling 64).
  // A line Recheck cleared keeps no words either: they may name them (ruling 71).
  if ((await core.problems(guild)).some(problem => problem.purpose === ROLES_BACK)) await refreshRolesBack(ctx, core, guild);
  else if (ROLES_BACK in (await pageWords(ctx, guild))) await raise(ctx, core, guild, ROLES_BACK, null);
  const name = apps[0]?.user_name ?? "";
  return { ok: true, text: COPY.deleted(safe(name || "That member"), apps.length), count: apps.length, name };
}

/** Above an application's answers in records: its AI notes, votes and notes. */
async function reviewLines(ctx: Ctx, app: App): Promise<string[]> {
  const votes = await listVotes(ctx, app.guild_id, app.number);
  const notes = await listNotes(ctx, app.guild_id, app.number);
  const up = votes.filter(vote => vote.vote > 0).map(vote => userMention(vote.user_id));
  const down = votes.filter(vote => vote.vote < 0).map(vote => userMention(vote.user_id));
  return [
    ...(app.ai?.summary ? [`**AI notes** ${safe(app.ai.summary)}`] : []),
    votes.length ? COPY.votes(up.length, up.join(", "), down.length, down.join(", ")) : COPY.noVotes,
    notes.length ? COPY.notes(notes.map(note => `${userMention(note.user_id)}. ${quote(safe(note.text))}`), 0) : COPY.noNotes,
  ];
}

/** `apply status`: your own applications here, and what's open. */
export async function statusCommand(event: CommandEvent, ctx: Ctx, core: AppsCore): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const now = Date.now();
  const lines = (await appsOf(ctx, guild, event.user.id)).filter(app => app.sent_at).map(app => {
    const again = app.reapply_at === null && (app.decided_at ?? 0) + settings.reapplyWait > now ? COPY.statusAgain((app.decided_at ?? 0) + settings.reapplyWait) : "";
    const state = app.status === "waiting" ? COPY.statusWaiting(app.sent_at!) : app.status === "interview" ? COPY.statusInterview
      : app.status === "accepted" ? COPY.statusAccepted(app.decided_at ?? 0) : app.status === "denied" ? COPY.statusDenied(app.decided_at ?? 0, again) : COPY.outcomes[app.status] ?? app.status;
    return `${titleOfApp(app)} · ${state}${app.thread_id && !app.answers_deleted_at ? ` · ${channelMention(app.thread_id)}` : ""}`;
  });
  const open = (await listPositions(ctx, guild)).filter(position => position.open && !position.removed).map(position => position.name);
  const panel = (await listPanels(ctx, guild))[0];
  await ctx.reply(box(COLORS.brand, [
    text(`## ${COPY.statusTitle}`),
    text(lines.join("\n") || COPY.notApplied),
    text(open.length ? COPY.openNow(open, panel ? channelMention(panel.channel_id) : "") : COPY.noneOpenShort),
  ], true));
}
