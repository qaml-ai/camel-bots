// Sending posts, and what happens when Discord says no (events.md §8.5). Everything goes out through core.post, which
// never throws for a refusal. A refused post alerts staff at once (one alert, edited as it goes), tries again 10
// minutes and an hour later, then pauses (repeating) or gives up (one-off). A deleted channel goes to the last step at
// once. "Busy" (slow down, a backlog) is tried again a minute later, 5 times. Alerts are capped at 3 a server an hour.
import type { Ctx, Message, Row } from "camel-bots";
import { COLORS, card, channelMention, errorText, nextRepeat, timestamp, userMention, type PostResult, type Repeat, type Timer } from "../core/index.ts";
import { ALERTS_PER_HOUR, LATE, TEXT, TRIES } from "./config.ts";
import type { AnnounceCore } from "./settings.ts";
import { getRow, patch, pingList, ruleOf, type PostRow } from "./store.ts";
import { checkChannel, passes } from "./channels.ts";
import { button, channelSelect, mentionLines, named, postMessage, row, say, variantsOf } from "./views.ts";

/** A post's name in alerts and lists: its title, or its first words. */
export const postName = (post: { title: string; body: string }) => post.title || variantsOf(post.body)[0]!.replace(/\s+/g, " ").slice(0, 40);

/** Run post `id`'s timer at `at` (epoch ms, the occurrence it is for, which the handler checks). */
export async function setPostTimer(core: AnnounceCore, guild: string, id: number, at: number): Promise<void> {
  await core.timers.set({ guild, kind: "post", key: String(id), when: new Date(at), data: { at } });
}

/** A post's message now (its next variant, the server's look) and its pings: the role at the top, then the 🔔 list. */
export async function sendPost(ctx: Ctx, core: AnnounceCore, post: PostRow, at: number): Promise<PostResult> {
  const settings = await core.settings(post.guild_id);
  const bell = post.ping_list === 1 && settings.pingList;
  const message = postMessage({
    title: post.title, body: post.body, picture: post.picture, variant: post.variant, zone: post.zone, style: settings.postStyle, bell,
    role: post.ping_role ? settings.pingRole : null,
  }, at, post.posts + 1);
  const to = { guild: post.guild_id, channel: post.channel_id, purpose: `post-${post.id}` };
  const sent = await core.post(to, message);
  // The pings are messages of their own, so the post itself always fits.
  if (sent.ok && bell) for (const line of mentionLines(await pingList(ctx, post.guild_id), TEXT.bellMentions, TEXT.bellMore)) await core.post(to, line);
  return sent;
}

/** A post that went out: counted, its next variant, a one-off done, and an open alert told it worked after all. */
export async function recordSent(ctx: Ctx, post: PostRow, id: string): Promise<void> {
  await patch(ctx, "announce_posts", post.guild_id, post.id, {
    fails: 0, retry_at: null, reason: "", posts: post.posts + 1, variant: post.variant + 1, last_at: Date.now(), last_message_id: id, last_channel_id: post.channel_id,
    ...(post.rule === null ? { state: "sent", next_at: null } : {}),
  });
  if (post.alert_id && post.fails > 0) await editAlert(ctx, post, card({ text: say(TEXT.alertWorked, { id: post.id, channel: channelMention(post.channel_id) }), color: COLORS.good }));
}

/** A post's timer: it posts the occurrence `at` once, setting the next one first; late ones go by the late rules. */
export async function postTimer(ctx: Ctx, core: AnnounceCore, timer: Timer): Promise<void> {
  const retry = timer.key.endsWith(":retry");
  const { at, busy = 0 } = (timer.data ?? {}) as { at: number; busy?: number };
  const post = await getRow<PostRow>(ctx, "announce_posts", timer.guild, parseInt(timer.key, 10));
  if (!post || post.state !== "scheduled" || (retry ? post.retry_at !== at : post.next_at !== at)) return;
  const rule = ruleOf(post);
  if (!retry) {
    const now = Date.now(), late = now - at;
    if (rule) {
      // The next one is set before this one posts, so one failure can't end the chain; a backlog is never posted.
      const next = nextRepeat(rule, Math.max(now, at), post.zone);
      await patch(ctx, "announce_posts", post.guild_id, post.id, { next_at: next });
      await setPostTimer(core, post.guild_id, post.id, next);
      post.next_at = next;
      if (late > Math.min(LATE.repeating, (next - at) / 4)) {
        await patch(ctx, "announce_posts", post.guild_id, post.id, { missed_at: at });
        return;
      }
    } else if (late > LATE.oneOff) {
      await patch(ctx, "announce_posts", post.guild_id, post.id, { state: "missed", next_at: null });
      await postAlert(ctx, core, post, say(TEXT.alertMissed, alertValues(post, at)), [row(button(`announce:a:${post.id}:now`, TEXT.postNow, "primary"))]);
      return;
    }
  }
  let sent: PostResult;
  try {
    sent = await sendPost(ctx, core, post, at);
  } catch (error) {
    // A bug, not a refusal: caught so this occurrence's bookkeeping (and the next one's timer) stays.
    core.log(`post #${post.id} failed: ${errorText(error)}`);
    sent = { ok: false, problem: "other", text: errorText(error) };
  }
  await afterSend(ctx, core, post, at, sent, busy, rule);
}

/** What a send of occurrence `at` leads to (events.md §8.5's table). */
async function afterSend(ctx: Ctx, core: AnnounceCore, post: PostRow, at: number, sent: PostResult, busy: number, rule: Repeat | null): Promise<void> {
  const guild = post.guild_id;
  if (sent.ok) return recordSent(ctx, post, sent.id);
  if (sent.problem === "busy" && busy < 5) {
    await patch(ctx, "announce_posts", guild, post.id, { retry_at: at });
    await core.timers.set({ guild, kind: "post", key: `${post.id}:retry`, when: new Date(Date.now() + 60_000), data: { at, busy: busy + 1 } });
    return;
  }
  if (sent.problem === "no_channel" || sent.problem === "empty") {
    core.log(`post #${post.id} can't be sent: ${sent.text}`);
    await patch(ctx, "announce_posts", guild, post.id, { state: "failed", reason: "other", next_at: null });
    return;
  }
  // "stopped": post() gave up on that channel after 3 refusals; the reason is the one it saw last.
  const kind = sent.problem === "stopped" ? post.reason || "other" : sent.problem === "busy" ? "other" : sent.problem;
  const fails = post.fails + 1;
  const values = { ...alertValues(post, at), reason: TEXT.reasons[kind] ?? TEXT.reasons.other! };
  if (fails >= 3 || kind === "gone" || kind === "invalid") {
    await patch(ctx, "announce_posts", guild, post.id, { state: rule ? "paused" : "failed", fails, reason: kind, retry_at: null, next_at: rule ? post.next_at : null, updated_at: Date.now() });
    await core.timers.cancel({ guild, kind: "post", key: String(post.id) });
    await core.timers.cancel({ guild, kind: "post", key: `${post.id}:retry` });
    const fix = kind === "gone" ? [row(channelSelect(`announce:a:${post.id}:chan`, TEXT.somewhereElse))] : [];
    const act = rule ? button(`announce:a:${post.id}:resume`, TEXT.resume, "primary") : button(`announce:a:${post.id}:now`, TEXT.postNow, "primary");
    return postAlert(ctx, core, post, say(rule ? TEXT.alertPaused : TEXT.alertGaveUp, values), [row(act), ...fix]);
  }
  // Tried again 10 minutes, then an hour later, or at its next time when that comes sooner (no double post).
  const later = Date.now() + TRIES[fails - 1]!;
  const tryAt = rule && post.next_at !== null && post.next_at <= later ? post.next_at : later;
  await patch(ctx, "announce_posts", guild, post.id, { fails, reason: kind, retry_at: tryAt === later ? at : null });
  if (tryAt === later) await core.timers.set({ guild, kind: "post", key: `${post.id}:retry`, when: new Date(later), data: { at } });
  await postAlert(ctx, core, post, say(fails === 1 ? TEXT.alertFirst : TEXT.alertSecond, { ...values, when: timestamp(tryAt, "R") }), [row(button(`announce:a:${post.id}:now`, TEXT.postNow, "primary"))]);
}

const alertValues = (post: PostRow, at: number) => ({ author: userMention(post.author_id), id: post.id, name: postName(post), channel: channelMention(post.channel_id), when: timestamp(at, "R") });

/** A post's alert: its open one edited, or a new one (within the cap), in the alerts channel or else where it was made. */
async function postAlert(ctx: Ctx, core: AnnounceCore, post: PostRow, text: string, rows: Row[]): Promise<void> {
  const message = card({ text, color: COLORS.bad, rows });
  if (await editAlert(ctx, post, message)) return;
  const sent = await sendAlert(ctx, core, post.guild_id, [post.home_channel_id], post.channel_id, message);
  if (sent) await patch(ctx, "announce_posts", post.guild_id, post.id, { alert_id: sent.id, alert_channel_id: sent.channel });
}

async function editAlert(ctx: Ctx, post: PostRow, message: Message): Promise<boolean> {
  if (!post.alert_id || !post.alert_channel_id) return false;
  try {
    await ctx.discord.edit(post.alert_id, message, post.alert_channel_id);
    return true;
  } catch {
    return false;
  }
}

/**
 * A new alert to staff: to the Staff alerts channel, else the first of `fallbacks` that isn't the failing channel. At
 * most ALERTS_PER_HOUR a server an hour, then one "More posts" line. Where it went, or null.
 */
export async function sendAlert(ctx: Ctx, core: AnnounceCore, guild: string, fallbacks: string[], failing: string, message: Message): Promise<{ id: string; channel: string } | null> {
  const hour = Math.floor(Date.now() / 3_600_000);
  const count = await ctx.kv.get<{ hour: number; n: number }>(`announce:alerts:${guild}`);
  const n = count?.hour === hour ? count.n : 0;
  if (n > ALERTS_PER_HOUR) return null;
  await ctx.kv.set(`announce:alerts:${guild}`, { hour, n: n + 1 });
  const settings = await core.settings(guild);
  const channels = [...new Set([settings.alertChannel, ...fallbacks.filter(channel => channel !== failing)])].filter((channel): channel is string => !!channel);
  for (const channel of channels) {
    const sent = await core.post({ guild, channel, purpose: "staff-alerts" }, n === ALERTS_PER_HOUR ? named(core, TEXT.alertMore) : message);
    if (sent.ok) return n === ALERTS_PER_HOUR ? null : { id: sent.id, channel };
  }
  return null;
}

/** Post it now (staff's button): counted when it goes out; a refusal is said to the person, not retried. */
export async function postNow(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<PostResult> {
  const sent = await sendPost(ctx, core, post, Date.now());
  if (sent.ok) await recordSent(ctx, post, sent.id);
  return sent;
}

/** Resume a paused post: its channel checked first; it stays paused, with today's reason, while that fails. */
export async function resumePost(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<{ ok: boolean; text: string }> {
  const check = await checkChannel(ctx, post.guild_id, post.channel_id, true);
  const rule = ruleOf(post);
  if (!passes(check) || !rule) {
    if (!passes(check)) await patch(ctx, "announce_posts", post.guild_id, post.id, { reason: check });
    return { ok: false, text: say(TEXT.pausedReason, { when: timestamp(post.updated_at, "R"), reason: reasonText(passes(check) ? post.reason : check, post.channel_id) }) };
  }
  const next = nextRepeat(rule, Date.now(), post.zone);
  await patch(ctx, "announce_posts", post.guild_id, post.id, { state: "scheduled", fails: 0, retry_at: null, next_at: next, reason: "", updated_at: Date.now() });
  // post() keeps answering "stopped" for 6 hours after 3 refusals: staff fixed the channel, so that ends now.
  await core.problem(post.guild_id, `post-${post.id}`, null);
  await setPostTimer(core, post.guild_id, post.id, next);
  return { ok: true, text: say(TEXT.resumed, { when: timestamp(next, "R") }) + (post.reason === "no_permission" ? `\n${TEXT.sendNote}` : "") };
}

/** A refusal's reason with its channel named, for the posts list and a post's card. */
export const reasonText = (kind: string, channel: string) => say(TEXT.reasonsIn[kind] ?? TEXT.reasonsIn.other!, { channel: channelMention(channel) });
