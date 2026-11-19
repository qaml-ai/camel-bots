// The posts list (`posts`) and each post's card (events.md §5.2.2): change, pause, resume, post now, copy, delete; a
// sent one-off's message edited or deleted in place, or posted again. Also the buttons on staff alerts (public: the
// post's author or the server's staff) and 🔔 Ping me for posts (anyone).
import type { Ctx, InteractionEvent, LayoutComponent, Message, Row } from "camel-bots";
import { COLORS, channelMention, errorText, idParts, isBusy, pageOf, pager, plural, privately, timestamp, userMention, type Job, type When } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { AnnounceCore } from "./settings.ts";
import { countRows, deleteRow, getPerson, getRow, patch, ruleOf, setPerson, type PostRow } from "./store.ts";
import { checkChannel, checkLine, passes } from "./channels.ts";
import { closeAlert, LOST_TIMER, mendPost, postName, postNow, reasonText, resumePost, setPostTimer } from "./deliver.ts";
import { edited, openDraft, pausedNotice, pictureOK, readTime } from "./composer.ts";
import { asContainer, button, channelSelect, describeRule, jump, named, panel, postMessage, row, say, show, zoneName } from "./views.ts";

const ICONS: Record<string, string> = { scheduled: "🕒", paused: "⏸️", sent: "✅", missed: "⚠️", failed: "⚠️" };
const PAGE = 10;
const back = row(button("announce:posts:0", TEXT.back));

export type PostStamp = Pick<PostRow, "updated_at" | "updated_by">;
export type PostPatch = Partial<Pick<PostRow, "channel_id" | "body" | "title" | "picture" | "ping_list" | "ping_role">> & PostStamp & { state?: "scheduled" | "paused" };

/** `posts`: scheduled and paused first, then those sent in the last 30 days, 10 a page. Opening it repairs late timers here. */
export async function postsList(ctx: Ctx, core: AnnounceCore, guild: string, page: number): Promise<Message> {
  const now = Date.now(), month = now - 30 * 86_400_000;
  const lateQuery = `select * from announce_posts where guild_id = ? and ${LOST_TIMER} limit 100`;
  const late = await ctx.sql.query<PostRow>(lateQuery, guild, now - 600_000, now - 600_000);
  for (const post of late) {
    if (core.callsLeft() < 80 || core.timeLeft() < 3_000) {
      await core.timers.set({ guild: "", kind: "sweep", key: "list", when: 1_000, data: { at: now, daily: false, stage: 1 } });
      break;
    }
    await mendPost(core, post);
  }
  const total = await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and (state in ('scheduled', 'paused') or (state in ('sent', 'missed', 'failed') and coalesce(last_at, updated_at) > ?))", guild, month);
  const at = Math.max(0, Math.min(page, Math.ceil(total / PAGE) - 1));
  const posts = await ctx.sql.query<PostRow>(
    "select * from announce_posts where guild_id = ? and (state in ('scheduled', 'paused') or (state in ('sent', 'missed', 'failed') and coalesce(last_at, updated_at) > ?)) order by state not in ('scheduled', 'paused'), id desc limit ? offset ?",
    guild, month, PAGE, at * PAGE,
  );
  const lines = [await pausedNotice(ctx, core, guild)];
  let heading = "";
  for (const post of posts) {
    const active = post.state === "scheduled" || post.state === "paused";
    if (heading !== (active ? TEXT.scheduledHeading : TEXT.sentHeading)) lines.push((heading = active ? TEXT.scheduledHeading : TEXT.sentHeading));
    const rule = ruleOf(post);
    const tail = post.state === "paused" ? (post.reason ? say(TEXT.listPaused, { reason: reasonText(post.reason, post.channel_id) }) : TEXT.listPausedHand)
      : post.state === "scheduled" ? (rule ? say(TEXT.listNext, { when: timestamp(post.next_at!, "R") }) : timestamp(post.next_at!, "F"))
      : timestamp(post.last_at ?? post.updated_at, "R");
    lines.push(`\`#${post.id}\` ${post.state === "scheduled" && rule ? "🔁" : ICONS[post.state]} **${postName(post)}** · ${channelMention(post.channel_id)} · ${tail}`);
  }
  const pick = posts.length && row({ type: "select", customId: "announce:pick", placeholder: TEXT.pickPost, options: posts.map(post => ({ label: `#${post.id} ${postName(post)}`.slice(0, 100), value: String(post.id) })) });
  const pages = pager("announce:posts", at, Math.ceil(total / PAGE));
  return panel(`## ${TEXT.postsTitle}\n${lines.filter(Boolean).join("\n") || named(core, TEXT.noPosts)}`, [pick, pages].filter((found): found is Row => !!found), COLORS.brand);
}

/** One post's card: the post as it will look, what it is and does, and its buttons. `notice`: the answer to a click. */
export async function postCard(ctx: Ctx, core: AnnounceCore, post: PostRow, notice = "", confirm = false): Promise<Message> {
  const settings = await core.settings(post.guild_id);
  const rule = ruleOf(post);
  const look = postMessage({ title: post.title, body: post.body, picture: post.picture, variant: post.variant, zone: post.zone, style: settings.postStyle, color: settings.postColor, bell: post.ping_list === 1, preview: true }, post.next_at ?? Date.now(), post.posts + 1);
  const active = post.state === "scheduled" || post.state === "paused";
  const next = post.next_at ? `${timestamp(post.next_at, "F")} (${timestamp(post.next_at, "R")})` : "";
  const what = rule ? say(post.state === "paused" ? TEXT.postRepeatPaused : TEXT.postRepeat, { rule: describeRule(rule).replace(/^e/, "E"), zone: zoneName(post.zone), when: next })
    : active ? say(TEXT.postOnce, { when: next }) : `${ICONS[post.state]} ${timestamp(post.last_at ?? post.updated_at, "R")}`;
  const posted = post.posts ? say(TEXT.postedTimes, { count: plural(post.posts, "time"), last: timestamp(post.last_at!, "R") }) : "";
  const changed = post.updated_by ? say(TEXT.changedBy, { who: userMention(post.updated_by), when: timestamp(post.updated_at, "R") }) : "";
  // Post now in a channel the bot isn't added to went out as a reply: only a command there can change it.
  const check = post.last_message_id && post.last_channel_id ? await checkChannel(ctx, core, post.guild_id, post.last_channel_id) : "ok";
  const outside = check !== "busy" && !passes(check);
  const lines = [
    say(TEXT.postLine, { id: post.id, rule: what }),
    say(TEXT.madeBy, { channel: channelMention(post.channel_id), author: userMention(post.author_id), made: timestamp(post.created_at, "R"), posted }) + changed,
    post.state === "paused" ? say(post.reason ? TEXT.pausedReason : TEXT.pausedHand, { when: timestamp(post.updated_at, "R"), reason: reasonText(post.reason, post.channel_id) }) : "",
    post.state === "failed" || post.state === "missed" ? say(post.state === "missed" ? TEXT.missedCard : TEXT.failedReason, { when: timestamp(post.updated_at, "R"), reason: reasonText(post.reason || "other", post.channel_id) }) : "",
    post.missed_at && active ? say(TEXT.missedNote, { when: timestamp(post.missed_at, "R") }) : "",
    outside ? say(named(core, TEXT.notAddedHere), { channel: channelMention(post.last_channel_id!) }) : "",
    check === "busy" ? checkLine(check, post.last_channel_id!, TEXT.checkLater) : "",
    post.code_key ? TEXT.codePost : "",
    notice,
  ];
  const id = `announce:p:${post.id}`;
  const pause = !!rule && (post.state === "paused" ? button(`${id}:resume`, TEXT.resume, "primary") : button(`${id}:pause`, TEXT.pause));
  const rows: Row[] = confirm ? [row(button(`${id}:delete-yes`, TEXT.deleteIt, "danger"), button(`${id}:keep`, TEXT.keepIt))]
    : post.code_key ? [row(pause, button(`${id}:now`, TEXT.postNow)), back]
    : active ? [
      row(button(`${id}:change`, TEXT.change, "secondary", { modal: "announce-edit" }), pause, button(`${id}:now`, TEXT.postNow), button(`${id}:copy`, TEXT.copy), button(`${id}:delete`, TEXT.del, "danger")),
      row(channelSelect(`${id}:chan`, TEXT.elsewhere, post.channel_id)), back,
    ]
    : [row(
      post.last_message_id ? button(`${id}:edit`, TEXT.editMessage, "secondary", { modal: "announce-edit" }) : button(`${id}:now`, TEXT.postNow),
      !!post.last_message_id && button(`${id}:unpost`, TEXT.deleteMessage, "danger"), button(`${id}:again`, TEXT.postAgain), button(`${id}:remove`, TEXT.remove),
    ), back];
  const info: LayoutComponent[] = [{ type: "text", content: lines.filter(Boolean).join("\n") }, ...rows];
  return { layout: [asContainer(look), { type: "container", accentColor: COLORS.muted, components: info as never }], ephemeral: true };
}

/** A click on a post's card (`announce:p:<id>:<action>`, private under `posts`) or a staff alert (`announce:a:…`, public). */
export async function postClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const guild = event.guild!;
  const [kind, idText, action] = idParts(event.customId);
  const post = await getRow<PostRow>(ctx, "announce_posts", guild, Number(idText));
  if (!post || post.state === "deleted") return void (await show(event, ctx, kind === "a" ? privately(TEXT.deleted) : panel(TEXT.deleted, [back])));
  if (event.user.id !== post.author_id && !(await core.isStaff(guild, event.user.id))) return void (await ctx.reply(privately(say(named(core, TEXT.onlyAuthor), { author: userMention(post.author_id) }))));
  if (kind === "a") return alertClick(event, ctx, core, post, action!);
  const stamp = { updated_at: Date.now(), updated_by: event.user.id };
  const value = event.values?.[0];
  let notice = "";
  if (action === "copy") return void (await ctx.reply(panel(`${TEXT.copied}\n\`\`\`\n${post.body}\n\`\`\``)));
  if (action === "delete") return void (await show(event, ctx, await postCard(ctx, core, post, say(TEXT.confirmDelete, { id: post.id }), true)));
  if (action === "again") return openDraft(event, ctx, core, post);
  if (action === "delete-yes" || action === "remove") {
    return void (await show(event, ctx, panel(await deletePost(ctx, core, post), [back])));
  }
  if (action === "pause") notice = await pausePost(ctx, core, post, stamp);
  if (action === "resume") notice = (await resumePost(ctx, core, post)).text;
  if (action === "now") notice = await nowAnswer(ctx, core, post);
  if (action === "chan" && value) {
    const check = await checkChannel(ctx, core, guild, value, true);
    if (passes(check)) await patch(ctx, "announce_posts", guild, post.id, { channel_id: value, ...stamp });
    else notice = checkLine(check, value, TEXT.checkLater);
  }
  if (action === "change") notice = await changePost(ctx, core, post, event.fields, stamp);
  if (action === "edit") notice = await editSent(ctx, core, post, event);
  if (action === "unpost" && post.last_message_id) {
    notice = await unpost(ctx, core, post);
  }
  await show(event, ctx, await postCard(ctx, core, (await getRow<PostRow>(ctx, "announce_posts", guild, post.id))!, notice));
}

/** Pause by hand: close the alert, clear any pending retry, and cancel the post's timer. */
export async function pausePost(ctx: Ctx, core: AnnounceCore, post: PostRow, stamp: PostStamp): Promise<string> {
  const guild = post.guild_id;
  await closeAlert(ctx, core, post);
  await patch(ctx, "announce_posts", guild, post.id, { state: "paused", reason: "", fails: 0, retry_at: null, retry_for: null, ...stamp });
  await core.timers.cancel({ guild, kind: "post", key: String(post.id) });
  return TEXT.paused;
}

/** Delete the saved post; messages it already sent stay. */
export async function deletePost(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<string> {
  const guild = post.guild_id;
  await closeAlert(ctx, core, post);
  // A code post stays as a row without its words, so the sweep doesn't make it again.
  if (post.code_key) await patch(ctx, "announce_posts", guild, post.id, { state: "deleted", body: "", next_at: null });
  else await deleteRow(ctx, "announce_posts", guild, post.id);
  await core.timers.cancel({ guild, kind: "post", key: String(post.id) });
  await core.problem(guild, `post-${post.id}`, null);
  return TEXT.deleted;
}

/** Post now, and what to say: where it went, or why it didn't. Busy sends wait in the queue. */
async function nowAnswer(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<string> {
  const sent = await postNow(ctx, core, post);
  return sent.ok ? say(TEXT.posted, { channel: channelMention(post.channel_id), link: jump(post.guild_id, post.channel_id, sent.id) }) : sent.problem === "busy" ? TEXT.busyLater : `⚠️ ${sent.text}`;
}

/** Change on a post that hasn't gone: new words, and a new time read in the server's current zone. */
async function changePost(ctx: Ctx, core: AnnounceCore, post: PostRow, fields: Record<string, string> | undefined, stamp: PostStamp): Promise<string> {
  const form = edited(fields, { text: post.body, title: post.title, picture: post.picture });
  const badPicture = !pictureOK(form.picture);
  if (badPicture) form.picture = post.picture;
  const change: PostPatch = { body: form.text, title: form.title, picture: form.picture, ...stamp };
  let when: When | undefined;
  if (form.when) {
    const reading = readTime(form, await core.timezone(post.guild_id));
    if (!reading.when) return reading.error!;
    when = reading.when;
  }
  await updatePost(ctx, core, post, change, when);
  return badPicture ? TEXT.badPicture : "";
}

/** Save changed fields and, when given, replace the time and any pending retry.
 * The page may also replace state: re-arm a failed post, or stop its old timer before posting an edit now.
 * Discord's edits omit state and keep their existing behaviour. */
export async function updatePost(ctx: Ctx, core: AnnounceCore, post: PostRow, values: PostPatch, when?: When): Promise<void> {
  const change: Record<string, string | number | null> = { ...values };
  if (when) {
    await closeAlert(ctx, core, post);
    // A new time ends a try again that was waiting: the post's one timer is set again below.
    Object.assign(change, { rule: when.repeat ? JSON.stringify(when.repeat) : null, zone: when.zone, next_at: when.at, fails: 0, retry_at: null, retry_for: null, missed_at: null });
    if (values.state) {
      change.reason = "";
      await core.problem(post.guild_id, `post-${post.id}`, null);
    }
    if ((values.state ?? post.state) === "scheduled") await setPostTimer(core, post.guild_id, post.id, when.at);
  }
  if (values.state === "paused" && post.state === "scheduled") {
    await core.timers.cancel({ guild: post.guild_id, kind: "post", key: String(post.id) });
  }
  await patch(ctx, "announce_posts", post.guild_id, post.id, change);
}

/** Edit the message of a post sent already, in place. A When typed here isn't used. */
async function editSent(ctx: Ctx, core: AnnounceCore, post: PostRow, event: Pick<InteractionEvent, "fields" | "user">, queued = false): Promise<string> {
  const form = edited(event.fields, { text: post.body, title: post.title, picture: post.picture });
  const badPicture = !pictureOK(form.picture);
  if (badPicture) form.picture = post.picture;
  const { postStyle, postColor } = await core.settings(post.guild_id);
  const message = postMessage({ title: form.title, body: form.text, picture: form.picture, variant: Math.max(0, post.variant - 1), zone: post.zone, style: postStyle, color: postColor, bell: post.ping_list === 1 }, post.last_at ?? Date.now(), post.posts);
  try {
    await ctx.discord.edit(post.last_message_id!, message, post.last_channel_id ?? undefined);
  } catch (error) {
    if (isBusy(error)) {
      if (queued) throw error;
      await core.queue.add(post.guild_id, "edit-post", [{ id: post.id, fields: event.fields, user: event.user }], "send");
      return TEXT.busyLater;
    }
    return /10008|Unknown Message|own messages/.test(errorText(error)) ? TEXT.messageGone : TEXT.reasons.other!;
  }
  await patch(ctx, "announce_posts", post.guild_id, post.id, { body: form.text, title: form.title, picture: form.picture, updated_at: Date.now(), updated_by: event.user.id });
  return badPicture ? TEXT.badPicture : form.when ? TEXT.timeNotUsed : "";
}

/** A public alert's buttons (Post now, Resume, Post it somewhere else): the post's author or the server's staff. */
async function alertClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore, post: PostRow, action: string): Promise<void> {
  if (action === "now" && !post.alert_id && !post.fails && !["missed", "failed"].includes(post.state)) {
    return void (await ctx.reply(privately(say(post.last_at !== null && post.last_at >= post.updated_at ? TEXT.alertWorked : TEXT.alertClosed, { id: post.id, channel: channelMention(post.channel_id) }))));
  }
  const value = event.values?.[0];
  if (action === "chan" && value) {
    const check = await checkChannel(ctx, core, post.guild_id, value, true);
    if (!passes(check)) return void (await ctx.reply(privately(checkLine(check, value, TEXT.checkLater))));
    await patch(ctx, "announce_posts", post.guild_id, post.id, { channel_id: value, updated_at: Date.now(), updated_by: event.user.id });
    post.channel_id = value;
  }
  // A repeating post resumes (in its new channel, if one was picked); a one-off posts now.
  const answer = action === "resume" || (action === "chan" && post.rule) ? (await resumePost(ctx, core, post)).text : await nowAnswer(ctx, core, post);
  await ctx.reply(privately(answer));
}

/** 🔔 Ping me for posts: anyone, on or off. */
export async function bellClick(event: InteractionEvent, ctx: Ctx): Promise<void> {
  const on = (await getPerson(ctx, event.guild!, event.user.id))?.pings !== 1;
  await setPerson(ctx, event.guild!, event.user.id, { pings: on });
  await ctx.reply(privately(on ? TEXT.bellOn : TEXT.bellOff));
}

/** The posts list's page buttons, and its select (a post's card). */
export async function listClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const guild = event.guild!;
  const post = event.customId === "announce:pick" ? await getRow<PostRow>(ctx, "announce_posts", guild, Number(event.values?.[0])) : null;
  if (post && event.user.id !== post.author_id && !(await core.isStaff(guild, event.user.id))) return void (await ctx.reply(privately(say(named(core, TEXT.onlyAuthor), { author: userMention(post.author_id) }))));
  await show(event, ctx, post ? await postCard(ctx, core, post) : await postsList(ctx, core, guild, pageOf(event.customId, "announce:posts")));
}

export async function unpost(ctx: Ctx, core: AnnounceCore, post: PostRow, queued = false): Promise<string> {
  try { await ctx.discord.delete(post.last_message_id!, post.last_channel_id ?? undefined); }
  catch (error) {
    if (isBusy(error)) {
      if (queued) throw error;
      await core.queue.add(post.guild_id, "delete-post", [{ id: post.id }], "delete");
      return TEXT.busyLater;
    }
    if (!/10008|Unknown Message/.test(errorText(error))) return TEXT.reasons.other!;
  }
  await patch(ctx, "announce_posts", post.guild_id, post.id, { last_message_id: null });
  return TEXT.deleted;
}

/** A sent message's edit or deletion, postponed by Discord. */
export async function postJob(job: Job, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const data = job.data as unknown as { id: number; fields?: Record<string, string>; user: InteractionEvent["user"] };
  const post = await getRow<PostRow>(ctx, "announce_posts", job.guild, data.id);
  if (!post?.last_message_id) return;
  if (job.kind === "edit-post") await editSent(ctx, core, post, data, true);
  else await unpost(ctx, core, post, true);
}
