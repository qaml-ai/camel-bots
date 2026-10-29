// The posts list (`posts`) and each post's card (events.md §5.2.2): change, pause, resume, post now, copy, delete; a
// sent one-off's message edited or deleted in place, or posted again. Also the buttons on staff alerts (public: the
// post's author or the server's staff) and 🔔 Ping me for posts (anyone).
import type { Ctx, InteractionEvent, LayoutComponent, Message, Row } from "camel-bots";
import { COLORS, channelMention, errorText, idParts, pageOf, pager, plural, privately, timestamp, userMention } from "../core/index.ts";
import { TEXT } from "./config.ts";
import type { AnnounceCore } from "./settings.ts";
import { countRows, deleteRow, getPerson, getRow, patch, ruleOf, setPerson, type PostRow } from "./store.ts";
import { checkChannel, checkLine, passes } from "./channels.ts";
import { postName, postNow, reasonText, resumePost, setPostTimer } from "./deliver.ts";
import { edited, openDraft, pausedNotice, readTime } from "./composer.ts";
import { asContainer, button, channelSelect, describeRule, jump, named, panel, postMessage, row, say, show, zoneName } from "./views.ts";

const ICONS: Record<string, string> = { scheduled: "🕒", paused: "⏸️", sent: "✅", missed: "⚠️", failed: "⚠️" };
const PAGE = 10;
const back = row(button("announce:posts:0", TEXT.back));

/** `posts`: scheduled and paused first, then those sent in the last 30 days, 10 a page. Opening it repairs late timers here. */
export async function postsList(ctx: Ctx, core: AnnounceCore, guild: string, page: number): Promise<Message> {
  const now = Date.now(), month = now - 30 * 86_400_000;
  const late = await ctx.sql.query<{ id: number; next_at: number }>("select id, next_at from announce_posts where guild_id = ? and state = 'scheduled' and next_at < ? limit 100", guild, now - 600_000);
  for (const post of late) await setPostTimer(core, guild, post.id, post.next_at);
  const total = await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and (state in ('scheduled', 'paused') or (state in ('sent', 'missed', 'failed') and updated_at > ?))", guild, month);
  const at = Math.max(0, Math.min(page, Math.ceil(total / PAGE) - 1));
  const posts = await ctx.sql.query<PostRow>(
    "select * from announce_posts where guild_id = ? and (state in ('scheduled', 'paused') or (state in ('sent', 'missed', 'failed') and updated_at > ?)) order by state not in ('scheduled', 'paused'), id desc limit ? offset ?",
    guild, month, PAGE, at * PAGE,
  );
  const lines = [await pausedNotice(ctx, core, guild)];
  let heading = "";
  for (const post of posts) {
    const active = post.state === "scheduled" || post.state === "paused";
    if (heading !== (active ? TEXT.scheduledHeading : TEXT.sentHeading)) lines.push((heading = active ? TEXT.scheduledHeading : TEXT.sentHeading));
    const rule = ruleOf(post);
    const tail = post.state === "paused" ? say(TEXT.listPaused, { reason: reasonText(post.reason, post.channel_id) })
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
  const look = postMessage({ title: post.title, body: post.body, picture: post.picture, variant: post.variant, zone: post.zone, style: settings.postStyle, bell: post.ping_list === 1, role: post.ping_role ? settings.pingRole : null }, post.next_at ?? Date.now(), post.posts + 1);
  const active = post.state === "scheduled" || post.state === "paused";
  const next = post.next_at ? `${timestamp(post.next_at, "F")} (${timestamp(post.next_at, "R")})` : "";
  const what = rule ? say(TEXT.postRepeat, { rule: describeRule(rule).replace(/^e/, "E"), zone: zoneName(post.zone), when: next })
    : active ? say(TEXT.postOnce, { when: next }) : `${ICONS[post.state]} ${timestamp(post.last_at ?? post.updated_at, "R")}`;
  const posted = post.posts ? say(TEXT.postedTimes, { count: plural(post.posts, "time"), last: timestamp(post.last_at!, "R") }) : "";
  const changed = post.updated_by ? say(TEXT.changedBy, { who: userMention(post.updated_by), when: timestamp(post.updated_at, "R") }) : "";
  // Post now in a channel the bot isn't added to went out as a reply: only a command there can change it.
  const outside = post.last_message_id && post.last_channel_id && !passes(await checkChannel(ctx, post.guild_id, post.last_channel_id));
  const lines = [
    say(TEXT.postLine, { id: post.id, rule: what }),
    say(TEXT.madeBy, { channel: channelMention(post.channel_id), author: userMention(post.author_id), made: timestamp(post.created_at, "R"), posted }) + changed,
    post.state === "paused" && post.reason ? say(TEXT.pausedReason, { when: timestamp(post.updated_at, "R"), reason: reasonText(post.reason, post.channel_id) }) : "",
    post.state === "failed" || post.state === "missed" ? say(TEXT.failedReason, { when: timestamp(post.updated_at, "R"), reason: reasonText(post.reason || "other", post.channel_id) }) : "",
    post.missed_at && active ? say(TEXT.missedNote, { when: timestamp(post.missed_at, "R") }) : "",
    outside ? say(named(core, TEXT.notAddedHere), { channel: channelMention(post.last_channel_id!) }) : "",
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
  if (kind === "a") return alertClick(event, ctx, core, post, action!);
  const stamp = { updated_at: Date.now(), updated_by: event.user.id };
  const value = event.values?.[0];
  let notice = "";
  if (action === "copy") return void (await ctx.reply(privately(`${TEXT.copied}\n\`\`\`\n${post.body}\n\`\`\``)));
  if (action === "delete") return void (await show(event, ctx, await postCard(ctx, core, post, say(TEXT.confirmDelete, { id: post.id }), true)));
  if (action === "again") return openDraft(event, ctx, core, post);
  if (action === "delete-yes" || action === "remove") {
    // A code post stays as a row without its words, so the sweep doesn't make it again.
    if (post.code_key) await patch(ctx, "announce_posts", guild, post.id, { state: "deleted", body: "", next_at: null });
    else await deleteRow(ctx, "announce_posts", guild, post.id);
    await core.timers.cancel({ guild, kind: "post", key: String(post.id) });
    await core.problem(guild, `post-${post.id}`, null);
    return void (await show(event, ctx, panel(TEXT.deleted, [back])));
  }
  if (action === "pause") {
    await patch(ctx, "announce_posts", guild, post.id, { state: "paused", reason: "", ...stamp });
    await core.timers.cancel({ guild, kind: "post", key: String(post.id) });
    notice = TEXT.paused;
  }
  if (action === "resume") notice = (await resumePost(ctx, core, post)).text;
  if (action === "now") notice = await nowAnswer(ctx, core, post);
  if (action === "chan" && value) {
    const check = await checkChannel(ctx, guild, value, true);
    if (passes(check)) await patch(ctx, "announce_posts", guild, post.id, { channel_id: value, ...stamp });
    else notice = checkLine(check, value);
  }
  if (action === "change") notice = await changePost(ctx, core, post, event.fields, stamp);
  if (action === "edit") notice = await editSent(ctx, core, post, event);
  if (action === "unpost" && post.last_message_id) {
    await ctx.discord.delete(post.last_message_id, post.last_channel_id ?? undefined).catch(() => undefined);
    await patch(ctx, "announce_posts", guild, post.id, { last_message_id: null });
    notice = TEXT.deleted;
  }
  await show(event, ctx, await postCard(ctx, core, (await getRow<PostRow>(ctx, "announce_posts", guild, post.id))!, notice));
}

/** Post now, and what to say: where it went, or why it didn't (said to the person; nothing is retried). */
async function nowAnswer(ctx: Ctx, core: AnnounceCore, post: PostRow): Promise<string> {
  const sent = await postNow(ctx, core, post);
  return sent.ok ? say(TEXT.posted, { channel: channelMention(post.channel_id), link: jump(post.guild_id, post.channel_id, sent.id) }) : `⚠️ ${sent.text}`;
}

/** Change on a post that hasn't gone: new words, and a new time read in the server's current zone. */
async function changePost(ctx: Ctx, core: AnnounceCore, post: PostRow, fields: Record<string, string> | undefined, stamp: object): Promise<string> {
  const form = edited(fields, { text: post.body, title: post.title, picture: post.picture });
  const change: Record<string, string | number | null> = { body: form.text, title: form.title, picture: form.picture, ...stamp };
  if (form.when) {
    const { when, error } = readTime(form, await core.timezone(post.guild_id));
    if (!when) return error!;
    Object.assign(change, { rule: when.repeat ? JSON.stringify(when.repeat) : null, zone: when.zone, next_at: when.at, fails: 0, missed_at: null });
    if (post.state === "scheduled") await setPostTimer(core, post.guild_id, post.id, when.at);
  }
  await patch(ctx, "announce_posts", post.guild_id, post.id, change);
  return "";
}

/** Edit the message of a post sent already, in place. A When typed here isn't used. */
async function editSent(ctx: Ctx, core: AnnounceCore, post: PostRow, event: InteractionEvent): Promise<string> {
  const form = edited(event.fields, { text: post.body, title: post.title, picture: post.picture });
  const { postStyle } = await core.settings(post.guild_id);
  const message = postMessage({ title: form.title, body: form.text, picture: form.picture, variant: Math.max(0, post.variant - 1), zone: post.zone, style: postStyle, bell: post.ping_list === 1 }, post.last_at ?? Date.now(), post.posts);
  try {
    await ctx.discord.edit(post.last_message_id!, message, post.last_channel_id ?? undefined);
  } catch (error) {
    return /10008|Unknown Message|own messages/.test(errorText(error)) ? TEXT.messageGone : `⚠️ ${errorText(error)}`;
  }
  await patch(ctx, "announce_posts", post.guild_id, post.id, { body: form.text, title: form.title, picture: form.picture, updated_at: Date.now(), updated_by: event.user.id });
  return form.when ? TEXT.timeNotUsed : "";
}

/** A public alert's buttons (Post now, Resume, Post it somewhere else): the post's author or the server's staff. */
async function alertClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore, post: PostRow, action: string): Promise<void> {
  if (event.user.id !== post.author_id && !(await core.isStaff(post.guild_id, event.user.id))) {
    return void (await ctx.reply(privately(say(named(core, TEXT.onlyAuthor), { author: userMention(post.author_id) }))));
  }
  const value = event.values?.[0];
  if (action === "chan" && value) {
    const check = await checkChannel(ctx, post.guild_id, value, true);
    if (!passes(check)) return void (await ctx.reply(privately(checkLine(check, value))));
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
  await show(event, ctx, post ? await postCard(ctx, core, post) : await postsList(ctx, core, guild, pageOf(event.customId, "announce:posts")));
}
