// Sending posts, and what happens when Discord says no (events.md §8.5). Everything goes out through core.post, which
// never throws for a refusal. A refused post alerts staff at once (one alert, edited as it goes), tries again 10
// minutes and an hour later, then pauses (repeating) or gives up (one-off). A deleted channel goes to the last step at
// once. "Busy" (slow down, a backlog) is tried again a minute later, until it can finish. Alerts are capped at 3 a server an hour.
//
// Each post has one timer (kind "post", key its number), for whatever it does next: its next occurrence (`{ at }`, the
// post's next_at), or a try again of one that failed (`{ at, retry }`, `retry` being the time in retry_at). Setting it
// again replaces it, so a change, a pause, a resume or the sweep's repair never leaves a second one behind.
import type { Ctx, Message, Row } from "camel-bots";
import { COLORS, card, channelMention, errorText, isBusy, nextRepeat, timestamp, userMention, type Job, type PostResult, type PostTarget, type Timer } from "../core/index.ts";
import { ALERTS_PER_HOUR, LATE, TEXT, TRIES } from "./config.ts";
import { pingRoleOf, type AnnounceCore } from "./settings.ts";
import { getRow, patch, pingList, ruleOf, type PostRow } from "./store.ts";
import { checkChannel, passes } from "./channels.ts";
import { button, channelSelect, mentionLines, named, postMessage, row, say, variantsOf } from "./views.ts";

/** Keep camel's transient refusals retryable, including messages core.post doesn't yet classify. */
export async function postTo(core: AnnounceCore, to: PostTarget, message: Message): Promise<PostResult> {
  const sent = await core.post(to, message);
  if (!sent.ok && sent.problem !== "busy" && isBusy(sent.text)) {
    await core.problem(to.guild, to.purpose, null);
    return { ...sent, problem: "busy" };
  }
  return sent;
}

/** A post's name in alerts and lists: its title, or its first words. */
export const postName = (post: { title: string; body: string }) => {
  const name = post.title || variantsOf(post.body)[0]!.replace(/\s+/g, " ").slice(0, 40);
  return name.replace(/<@&\d+>/g, "@role");
};

/** What a post's timer carries: the occurrence it is for, and (a try again) the time the post's retry_at says. */
export type PostTimerData = { at: number; retry?: number; busy?: number };

/** Set post `id`'s timer for `when`: the occurrence `when` unless `data` says otherwise. */
export const setPostTimer = (core: AnnounceCore, guild: string, id: number, when: number, data: PostTimerData = { at: when }): Promise<void> =>
  core.timers.set({ guild, kind: "post", key: String(id), when: new Date(when), data });

/** The scheduled posts whose timer is lost: waiting on a try again that is 10 minutes late, or on an occurrence that is. */
export const LOST_TIMER = "state = 'scheduled' and ((retry_at is null and next_at < ?) or retry_at < ?)";

/** A late post's timer set again: its try again when one was waiting, else its next occurrence. */
export const mendPost = (core: AnnounceCore, post: Pick<PostRow, "guild_id" | "id" | "next_at" | "retry_at" | "retry_for">): Promise<void> =>
  post.retry_at !== null
    ? setPostTimer(core, post.guild_id, post.id, post.retry_at, { at: post.retry_for ?? post.next_at ?? post.retry_at, retry: post.retry_at })
    : setPostTimer(core, post.guild_id, post.id, post.next_at!);

/** A post's message now (its next variant, the server's look) and its pings: the role at the top, then the 🔔 list. */
export async function sendPost(ctx: Ctx, core: AnnounceCore, post: PostRow, at: number): Promise<PostResult> {
  const settings = await core.settings(post.guild_id);
  const bell = post.ping_list === 1 && settings.pingList;
  const message = postMessage({
    title: post.title, body: post.body, picture: post.picture, variant: post.variant, zone: post.zone, style: settings.postStyle, color: settings.postColor, bell,
    role: post.ping_role ? pingRoleOf(settings) : null,
  }, at, post.posts + 1);
  const to = { guild: post.guild_id, channel: post.channel_id, purpose: `post-${post.id}` };
  const sent = await postTo(core, to, message);
  // The pings are messages of their own, so the post itself always fits.
  if (sent.ok && bell) {
    const lines = mentionLines(await pingList(ctx, post.guild_id), TEXT.bellMentions, TEXT.bellMore);
    for (let i = 0; i < lines.length; i++) {
      const ping = await postTo(core, to, lines[i]!);
      if (!ping.ok && ping.problem === "busy") {
        await core.queue.add(post.guild_id, "send", lines.slice(i).map(message => ({ ...to, message })), "send");
        break;
      }
    }
  }
  return sent;
}

/** A post that went out: counted, its next variant, a one-off done; an open alert says it worked after all, and is closed. */
export async function recordSent(ctx: Ctx, core: AnnounceCore, post: PostRow, id: string): Promise<void> {
  await patch(ctx, "announce_posts", post.guild_id, post.id, {
    fails: 0, retry_at: null, retry_for: null, reason: "", posts: post.posts + 1, variant: post.variant + 1, last_at: Date.now(), last_message_id: id, last_channel_id: post.channel_id,
    missed_at: null, alert_id: null, alert_channel_id: null, ...(post.rule === null ? { state: "sent", next_at: null } : {}),
  });
  // Edited without its buttons (a missed one-off's Post now goes); the next failure sends a new alert, which notifies.
  if (post.alert_id) await editAlert(ctx, core, post, card({ text: say(TEXT.alertWorked, { id: post.id, channel: channelMention(post.channel_id) }), color: COLORS.good }), true);
}

/** A post's timer: it posts the occurrence once, setting the next one first; late ones go by the late rules. */
export async function postTimer(ctx: Ctx, core: AnnounceCore, timer: Timer): Promise<void> {
  const { at, retry, busy = 0 } = (timer.data ?? {}) as PostTimerData;
  const post = await getRow<PostRow>(ctx, "announce_posts", timer.guild, parseInt(timer.key, 10));
  // A try again runs while it is the one pending; an occurrence, while the post still waits on it.
  if (!post || post.state !== "scheduled" || (retry === undefined ? post.next_at !== at : post.retry_at !== retry)) return;
  const rule = ruleOf(post);
  if (retry === undefined) {
    const now = Date.now(), late = now - at;
    if (rule) {
      // The next one is set before this one posts, so one failure can't end the chain; a backlog is never posted.
      const next = nextRepeat(rule, Math.max(now, at), post.zone);
      await patch(ctx, "announce_posts", post.guild_id, post.id, { next_at: next });
      await setPostTimer(core, post.guild_id, post.id, next);
      post.next_at = next;
      if (late > Math.min(LATE.repeating, (next - at) / 4)) return void (await patch(ctx, "announce_posts", post.guild_id, post.id, { missed_at: at }));
    } else if (late > LATE.oneOff) {
      await patch(ctx, "announce_posts", post.guild_id, post.id, { state: "missed", next_at: null, updated_at: Date.now() });
      return postAlert(ctx, core, post, say(TEXT.alertMissed, alertValues(post, at)), [row(button(`announce:a:${post.id}:now`, TEXT.postNow, "primary"))]);
    }
  }
  let sent: PostResult;
  try {
    sent = await sendPost(ctx, core, post, at);
  } catch (error) {
    // Slow down is no refusal: it is tried again. Anything else is a bug, caught so this occurrence's bookkeeping (and the next one's timer) stays.
    core.log(`post #${post.id} failed: ${errorText(error)}`);
    sent = { ok: false, problem: isBusy(error) ? "busy" : "other", text: errorText(error) };
  }
  await afterSend(ctx, core, post, at, sent, busy, retry !== undefined);
}

/** What a send of occurrence `at` leads to (events.md §8.5's table), and the post's timer for what it does next. */
async function afterSend(ctx: Ctx, core: AnnounceCore, post: PostRow, at: number, sent: PostResult, busy: number, wasRetry: boolean): Promise<void> {
  const guild = post.guild_id, rule = ruleOf(post);
  /** A try again at `when` (kept in retry_at), or no try: the next occurrence's timer again, when a try again had taken it. */
  const after = async (when?: number, extra: { busy?: number } = {}) => {
    if (when) {
      await patch(ctx, "announce_posts", guild, post.id, { retry_at: when, retry_for: at });
      await setPostTimer(core, guild, post.id, when, { at, retry: when, ...extra });
    } else if (wasRetry && rule && post.next_at !== null) await setPostTimer(core, guild, post.id, post.next_at);
  };
  if (sent.ok) {
    await recordSent(ctx, core, post, sent.id);
    return after();
  }
  if (sent.problem === "busy") return after(Date.now() + 60_000, { busy: busy + 1 });
  if (sent.problem === "no_channel" || sent.problem === "empty") {
    core.log(`post #${post.id} can't be sent: ${sent.text}`);
    return void (await patch(ctx, "announce_posts", guild, post.id, { state: "failed", reason: "other", updated_at: Date.now(), next_at: null, retry_at: null, retry_for: null }));
  }
  // "stopped": post() gave up on that channel after 3 refusals; the reason is the one it saw last.
  const kind = sent.problem === "stopped" ? post.reason || "other" : sent.problem;
  const fails = post.fails + 1;
  const values = { ...alertValues(post, at), reason: TEXT.reasons[kind] ?? TEXT.reasons.other! };
  if (fails >= 3 || kind === "gone" || kind === "invalid") {
    await patch(ctx, "announce_posts", guild, post.id, { state: rule ? "paused" : "failed", fails, reason: kind, retry_at: null, retry_for: null, next_at: rule ? post.next_at : null, updated_at: Date.now() });
    await core.timers.cancel({ guild, kind: "post", key: String(post.id) });
    const fix = kind === "gone" ? [row(channelSelect(`announce:a:${post.id}:chan`, TEXT.somewhereElse))] : [];
    const act = rule ? button(`announce:a:${post.id}:resume`, TEXT.resume, "primary") : button(`announce:a:${post.id}:now`, TEXT.postNow, "primary");
    return postAlert(ctx, core, post, say(rule ? TEXT.alertPaused : TEXT.alertGaveUp, values), [row(act), ...fix]);
  }
  // Tried again 10 minutes, then an hour later, or at its next time when that comes sooner (no double post).
  const later = Date.now() + TRIES[fails - 1]!;
  const sooner = rule && post.next_at !== null && post.next_at <= later;
  await patch(ctx, "announce_posts", guild, post.id, { fails, reason: kind, retry_at: null, retry_for: null });
  await after(sooner ? undefined : later);
  await postAlert(ctx, core, post, say(fails === 1 ? TEXT.alertFirst : TEXT.alertSecond, { ...values, when: timestamp(sooner ? post.next_at! : later, "R") }), [row(button(`announce:a:${post.id}:now`, TEXT.postNow, "primary"))]);
}

const alertValues = (post: PostRow, at: number) => ({ author: userMention(post.author_id), id: post.id, name: postName(post), channel: channelMention(post.channel_id), when: timestamp(at, "R") });

/**
 * A post's alert: its open one edited, or a new one (within the cap) in the Staff alerts channel, else where the post
 * was made when that isn't the failing channel. At most ALERTS_PER_HOUR new ones a server an hour, then one "More
 * posts" line. Every alert goes through here, from a timer or the sweep: Discord saying "slow down" throws, so the
 * timer runs again later with nothing half done.
 */
export async function postAlert(ctx: Ctx, core: AnnounceCore, post: PostRow, text: string, rows: Row[], queued = false): Promise<void> {
  const message = card({ text, color: COLORS.bad, rows });
  if (await editAlert(ctx, core, post, message)) return;
  const guild = post.guild_id, hour = Math.floor(Date.now() / 3_600_000);
  const count = await ctx.kv.get<{ hour: number; n: number }>(`announce:alerts:${guild}`);
  const n = count?.hour === hour ? count.n : 0;
  if (n > ALERTS_PER_HOUR) return;
  const { alertChannel } = await core.settings(guild);
  for (const channel of new Set([alertChannel, post.home_channel_id === post.channel_id ? null : post.home_channel_id])) {
    if (!channel) continue;
    const sent = await postTo(core, { guild, channel, purpose: "staff-alerts" }, n === ALERTS_PER_HOUR ? named(core, TEXT.alertMore) : message);
    if (sent.ok) {
      await ctx.kv.set(`announce:alerts:${guild}`, { hour, n: n + 1 });
      if (n < ALERTS_PER_HOUR) await patch(ctx, "announce_posts", guild, post.id, { alert_id: sent.id, alert_channel_id: channel });
      return;
    }
    if (sent.problem === "busy") {
      if (queued) throw new Error(`slow down: ${sent.text}`);
      const current = await getRow<PostRow>(ctx, "announce_posts", guild, post.id);
      await core.queue.add(guild, "alert", [{ id: post.id, text, rows, fails: current?.fails, state: current?.state }], "send");
      return;
    }
  }
}

/** Edit a post's open alert. False when it has none or it can't be edited (deleted). Busy queues only the edit, so a successful post never sends again. */
async function editAlert(ctx: Ctx, core: AnnounceCore, post: PostRow, message: Message, closed = false): Promise<boolean> {
  if (!post.alert_id || !post.alert_channel_id) return false;
  try {
    await ctx.discord.edit(post.alert_id, message, post.alert_channel_id);
    return true;
  } catch (error) {
    if (isBusy(error)) {
      const current = await getRow<PostRow>(ctx, "announce_posts", post.guild_id, post.id);
      await core.queue.add(post.guild_id, "edit-alert", [{ id: post.alert_id, channel: post.alert_channel_id, message, post: post.id, closed, fails: current?.fails }], "send");
      return true;
    }
    return false;
  }
}

/** A person changed the post: close its old alert without leaving live buttons. */
export async function closeAlert(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<void> {
  if (!post.alert_id) return;
  await patch(ctx, "announce_posts", post.guild_id, post.id, { alert_id: null, alert_channel_id: null });
  await editAlert(ctx, core, post, card({ text: say(TEXT.alertClosed, { id: post.id }), color: COLORS.muted }), true);
}

/** Post it now (staff's button, the composer's Post now): counted when it goes out; a refusal is said to the person, not retried. */
export async function postNow(ctx: Ctx, core: AnnounceCore, post: PostRow, queued = false): Promise<PostResult> {
  const sent = await sendPost(ctx, core, post, Date.now());
  if (!sent.ok) {
    if (sent.problem === "busy") {
      if (queued) throw new Error(`slow down: ${sent.text}`);
      await core.queue.add(post.guild_id, "post-now", [{ id: post.id, posts: post.posts }], "send");
    }
    return sent;
  }
  await recordSent(ctx, core, post, sent.id);
  // A one-off is done, so its timer goes; a repeating post that was waiting on a try again goes back to waiting for its next time.
  if (!post.rule) await core.timers.cancel({ guild: post.guild_id, kind: "post", key: String(post.id) });
  else if (post.retry_at !== null && post.next_at !== null) await setPostTimer(core, post.guild_id, post.id, post.next_at);
  return sent;
}

/** Resume a paused post: its channel checked first; it stays paused, with today's reason, while that fails. */
export async function resumePost(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<{ ok: boolean; text: string }> {
  const check = await checkChannel(ctx, core, post.guild_id, post.channel_id, true);
  if (check === "busy") {
    await core.timers.set({ guild: post.guild_id, kind: "resume", key: String(post.id), when: 60_000 });
    return { ok: false, text: say(TEXT.checkRetry, { channel: channelMention(post.channel_id) }) };
  }
  const rule = ruleOf(post);
  if (!passes(check) || !rule) {
    if (!passes(check)) await patch(ctx, "announce_posts", post.guild_id, post.id, { reason: check });
    return { ok: false, text: say(TEXT.pausedReason, { when: timestamp(post.updated_at, "R"), reason: reasonText(passes(check) ? post.reason : check, post.channel_id) }) };
  }
  await closeAlert(ctx, core, post);
  const next = nextRepeat(rule, Date.now(), post.zone);
  // The old alert is done with: a later failure sends a new one, which notifies staff.
  await patch(ctx, "announce_posts", post.guild_id, post.id, { state: "scheduled", fails: 0, retry_at: null, retry_for: null, next_at: next, reason: "", alert_id: null, alert_channel_id: null, updated_at: Date.now() });
  // post() keeps answering "stopped" for 6 hours after 3 refusals: staff fixed the channel, so that ends now.
  await core.problem(post.guild_id, `post-${post.id}`, null);
  await setPostTimer(core, post.guild_id, post.id, next);
  return { ok: true, text: say(TEXT.resumed, { when: timestamp(next, "R") }) + (post.reason === "no_permission" ? `\n${TEXT.sendNote}` : "") };
}

/** A refusal's reason with its channel named, for the posts list and a post's card. */
export const reasonText = (kind: string, channel: string) => say(TEXT.reasonsIn[kind] ?? TEXT.reasonsIn.other!, { channel: channelMention(channel) });

/** Retries of an alert edit or a ping never resend the post that already went out. */
export async function announceJob(job: Job, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const data = job.data as unknown as { id: number | string; post: number; posts: number; fails: number; state: string; closed: boolean; channel: string; purpose: string; message: Message; text: string; rows: Row[] };
  if (job.kind === "post-now") {
    const post = await getRow<PostRow>(ctx, "announce_posts", job.guild, Number(data.id));
    if (post && post.state !== "deleted" && post.posts === data.posts) await postNow(ctx, core, post, true);
  } else if (job.kind === "alert") {
    const post = await getRow<PostRow>(ctx, "announce_posts", job.guild, Number(data.id));
    if (post && post.fails === data.fails && post.state === data.state) await postAlert(ctx, core, post, data.text, data.rows, true);
  } else if (job.kind === "edit-alert") {
    if (!data.closed) {
      const post = await getRow<PostRow>(ctx, "announce_posts", job.guild, data.post);
      if (!post || post.alert_id !== data.id || post.fails !== data.fails) return;
    }
    try { await ctx.discord.edit(String(data.id), data.message, data.channel); } catch (error) { if (isBusy(error)) throw error; }
  } else if (job.kind === "send") {
    const sent = await postTo(core, { guild: job.guild, channel: data.channel, purpose: data.purpose }, data.message);
    if (!sent.ok && sent.problem === "busy") throw new Error(`slow down: ${sent.text}`);
  }
}
