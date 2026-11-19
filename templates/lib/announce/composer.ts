// The composer (events.md §5.2): `post` opens its form; the submit makes a draft and a private preview that shows the
// post exactly as it will look, then where, when, how often, the channel check and the pings. Every click edits the
// preview in place; Post now or Schedule it saves the post (write first, then post).
import type { Ctx, InteractionEvent, LayoutComponent, Message } from "camel-bots";
import { COLORS, channelMention, idParts, parseWhen, plural, timestamp, zonedParts, zonedTime, type PostProblem, type When } from "../core/index.ts";
import { DEFAULT_TIME, EVERYONE, ROLE_PINGS, LIMITS, TEXT } from "./config.ts";
import { pingRoleOf, type AnnounceCore } from "./settings.ts";
import { countRows, deleteRow, getDraft, getRow, insertRow, patch, saveDraft, updateDraft, type PostRow } from "./store.ts";
import { checkChannel, checkLine, passes } from "./channels.ts";
import { recordSent, sendPost, setPostTimer } from "./deliver.ts";
import { asContainer, button, channelSelect, describeRule, jump, named, otherHalf, panel, postMessage, row, say, show, variantsOf, zoneName, zoneSelect } from "./views.ts";

/** What the composer's form said, and the choices made on its preview since. */
export interface PostDraft {
  text: string; title: string; picture: string; when: string; channel: string; home: string;
  /** "pm" after Make it 9:00 PM; `at` after Yes, that or One week later; the two ping toggles. */
  ampm?: "am" | "pm"; at?: number; ping?: boolean; role?: boolean;
}

/** Ready to save: a parsed instant with an optional Repeat rule, or null for Post now. */
export interface PostValues {
  channel: string; title: string; text: string; picture: string; when: When | null; zone: string;
  ping_list?: boolean; ping_role?: boolean;
  /** The composer's channel. Only an immediate reply there may bypass a failed channel check. */
  home?: string;
}

export type PostRefusal = {
  ok: false; kind: "picture" | "text" | "time" | "past" | "far" | "often" | "limit" | "channel" | "send";
  text: string; problem?: PostProblem;
};
export type CreatePostResult =
  | { ok: true; kind: "scheduled" | "queued"; id: number; at: number }
  | { ok: true; kind: "posted"; id: number; messageId: string }
  | PostRefusal;

/** Checks for a picked time; typed times get these checks from parseWhen. Past keeps TEXT.past's {when} slot for the caller. */
export function validatePostTime(when: When, now = Date.now()): PostRefusal | null {
  if (!Number.isFinite(when.at)) return { ok: false, kind: "time", text: TEXT.unclear };
  if (when.at <= now) return { ok: false, kind: "past", text: TEXT.past };
  if (when.at - now > 366 * 86_400_000) return { ok: false, kind: "far", text: TEXT.farPost };
  if (when.repeat?.kind === "hours" && !(when.repeat.every >= 1)) return { ok: false, kind: "often", text: TEXT.oftenPost };
  return null;
}

/** An optional picture must be a parsable web URL. */
export function pictureOK(picture: string): boolean {
  if (!picture) return true;
  // The bot runtime has no URL constructor. Accept web hosts with an optional port and path.
  const url = /^https?:\/\/([^\s<>/:?#]+)(?::(\d{1,5}))?(?:[/?#][^\s<>]*)?$/i.exec(picture);
  if (!url || url[1]!.includes("..") || (url[2] && +url[2] > 65535)) return false;
  if (/(?:^|\.)(?:\d+|0x[\da-f]*)$/i.test(url[1]!)) {
    const parts = url[1]!.split(".");
    if (parts.length !== 4 || parts.some(part => !/^(0|[1-9]\d*)$/.test(part) || +part > 255)) return false;
  }
  return true;
}

type Reading = { when: When | null; error?: string; suggest?: number };

/** The form's text fields, each kept as it was when left empty ("none" removes a title or a picture). */
export function edited(fields: Record<string, string> | undefined, now: { text: string; title: string; picture: string }) {
  const keep = (value: string | undefined, old: string, removable: boolean) => {
    const typed = (value ?? "").trim();
    return !typed ? old : removable && typed.toLowerCase() === "none" ? "" : typed;
  };
  return { text: keep(fields?.text, now.text, false), title: keep(fields?.title, now.title, true), picture: keep(fields?.picture, now.picture, true), when: (fields?.when ?? "").trim() };
}

/** A post's typed time in the server's zone. Posts read an hour without am or pm as written (9 is 9:00 AM: posts are mostly mornings). */
export function readTime(draft: Pick<PostDraft, "when" | "at" | "ampm">, zone: string): Reading {
  if (draft.at) return { when: { at: draft.at, zone } };
  if (!draft.when) return { when: null };
  const read = parseWhen(draft.when, Date.now(), zone, { ampm: draft.ampm ?? "am", time: DEFAULT_TIME });
  if (!("error" in read)) return { when: read };
  const words: Record<string, string> = { unknown: TEXT.unclear, month: TEXT.month, far: TEXT.farPost, often: TEXT.oftenPost };
  return read.suggest ? { when: null, error: say(TEXT.past, { when: timestamp(read.suggest, "F") }), suggest: read.suggest } : { when: null, error: words[read.error] ?? read.text };
}

export async function pausedNotice(ctx: Ctx, core: AnnounceCore, guild: string): Promise<string> {
  const paused = await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and state = 'paused' and reason != ''", guild);
  return paused ? say(named(core, TEXT.pausedNotice), { count: paused === 1 ? "1 post is" : `${paused} posts are` }) : "";
}

/** The preview: the post as it will look, then the controls. `notice`: why the last click didn't save. */
async function preview(ctx: Ctx, core: AnnounceCore, guild: string, n: number, draft: PostDraft, user: string, notice = ""): Promise<Message> {
  const settings = await core.settings(guild);
  const zone = await core.timezone(guild);
  const noZone = zone === "UTC" && !(await ctx.kv.get(`announce:utc:${guild}`));
  const askZone = noZone && await core.isStaff(guild, user);
  const reading = readTime(draft, zone);
  const repeat = reading.when?.repeat;
  const check = await checkChannel(ctx, core, guild, draft.channel);
  // The ping list and the role: on by default for one-offs, off for repeating posts.
  const ping = settings.pingList && (draft.ping ?? !repeat);
  const role = pingRoleOf(settings) && (draft.role ?? !repeat) ? pingRoleOf(settings) : null;
  const count = ping ? await countRows(ctx, "select count(*) as n from announce_people where guild_id = ? and pings = 1", guild) : 0;
  const at = reading.when?.at ?? Date.now();
  const look = postMessage({ title: draft.title, body: draft.text, picture: draft.picture, variant: 0, zone: reading.when?.zone ?? zone, style: settings.postStyle, color: settings.postColor, bell: ping, preview: true }, at, 1);
  const variants = variantsOf(draft.text).length;
  const lines = [
    notice || (await pausedNotice(ctx, core, guild)),
    reading.error ? "" : say(TEXT.postsIn, { channel: channelMention(draft.channel), when: reading.when ? `${timestamp(at, "F")} (${timestamp(at, "R")})` : TEXT.now }) + (repeat ? say(TEXT.repeats, { rule: describeRule(repeat) }) : ""),
    noZone ? (askZone ? TEXT.noZone : TEXT.noZoneMember) : reading.when ? say(TEXT.zoneLine, { zone: zoneName(reading.when.zone), clock: timestamp(at, "t") }) : "",
    reading.error ?? checkLine(check, draft.channel),
    ping ? (count ? say(TEXT.pingsList, { count: plural(count, "person", "people") }) : TEXT.pingsNobody) : "",
    role ? TEXT.pingsRole : "",
    /<@&\d+>/.test(draft.text) ? (ROLE_PINGS ? TEXT.rolesPing : TEXT.rolesQuiet) : "",
    !EVERYONE && /@(everyone|here)\b/.test(draft.text) ? TEXT.everyoneText : "",
    ping && count ? TEXT.listStill : "",
    repeat ? (variants > 1 ? say(TEXT.variantsShown, { count: variants }) : TEXT.variantsTip) : "",
    /cdn\.discordapp\.com|media\.discordapp\.net/.test(draft.picture) && (repeat || at - Date.now() > 20 * 3_600_000) ? TEXT.discordPicture : "",
  ];
  const id = `announce:d:${n}`;
  const now = !reading.when;
  // Check again replaces Schedule it when the check failed, except Post now in this same channel, where the bot is answering.
  const main = reading.suggest ? button(`${id}:yes`, TEXT.yesThat, "primary")
    : reading.error ? null
    : !passes(check) && !(check !== "busy" && now && draft.channel === draft.home) ? button(`${id}:check`, TEXT.checkAgain, "primary")
    : button(`${id}:send`, now ? TEXT.postNow : TEXT.schedule, "primary");
  const toggle = (on: unknown) => (on ? TEXT.on : TEXT.off);
  const controls: LayoutComponent[] = [
    { type: "text", content: lines.filter(Boolean).join("\n") },
    row(channelSelect(`${id}:chan`, TEXT.elsewhere, draft.channel)),
    ...(askZone ? [zoneSelect(`${id}:zone`)] : []),
    row(main, button(`${id}:change`, TEXT.change, "secondary", { modal: "announce-edit" }), button(`${id}:cancel`, TEXT.cancel)),
    row(
      reading.when?.ambiguous && !draft.at && button(`${id}:flip`, say(TEXT.makeIt, { time: otherHalf(at, reading.when.zone) })),
      reading.when && !repeat && !draft.at && /\bnext\b/i.test(draft.when) && button(`${id}:week`, TEXT.oneWeekLater),
      settings.pingList && button(`${id}:ping`, say(TEXT.pingList, { state: toggle(ping) })),
      !!pingRoleOf(settings) && button(`${id}:role`, say(TEXT.pingRole, { state: toggle(role) })),
      button(`${id}:copy`, TEXT.copy),
    ),
  ];
  return { layout: [asContainer(look), { type: "container", accentColor: COLORS.muted, components: controls as never }], ephemeral: true };
}

/** The form's submit (`post`), or Post again on a sent post: a new draft, replacing an older one, and its preview. */
export async function openDraft(event: InteractionEvent, ctx: Ctx, core: AnnounceCore, from?: PostRow): Promise<void> {
  const guild = event.guild!;
  const form = from ? { text: from.body, title: from.title, picture: from.picture, when: "" } : edited(event.fields, { text: "", title: "", picture: "" });
  const badPicture = !pictureOK(form.picture);
  if (badPicture) form.picture = "";
  const channel = from?.channel_id ?? event.selected?.channel?.[0] ?? (await core.settings(guild)).postChannel ?? event.channel;
  const draft: PostDraft = { ...form, channel, home: event.channel };
  await ctx.reply(await preview(ctx, core, guild, await saveDraft(ctx, guild, event.user.id, draft), draft, event.user.id, badPicture ? TEXT.badPicture : ""));
}

/** A click on a preview (`announce:d:<draft>:<action>`). A draft that isn't the newest gets the "newer post" answer. */
export async function draftClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  const [, n, action] = idParts(event.customId);
  const draft = await getDraft<PostDraft>(ctx, guild, user, Number(n));
  if (typeof draft === "string") return void (await show(event, ctx, panel(draft === "expired" ? named(core, TEXT.expired) : TEXT.newer)));
  const zone = await core.timezone(guild);
  const value = event.values?.[0];
  const repeats = () => !!readTime(draft, zone).when?.repeat;
  if (action === "cancel") {
    await updateDraft(ctx, guild, user, null);
    return void (await show(event, ctx, panel(TEXT.notPosted)));
  }
  if (action === "copy") return void (await ctx.reply(panel(`${TEXT.copied}\n\`\`\`\n${draft.text}\n\`\`\``)));
  if (action === "send") return save(event, ctx, core, Number(n), draft);
  if (action === "check") await checkChannel(ctx, core, guild, draft.channel, true);
  if (action === "chan" && value) draft.channel = value;
  if (action === "ping") draft.ping = !(draft.ping ?? !repeats());
  if (action === "role") draft.role = !(draft.role ?? !repeats());
  if (action === "flip") draft.ampm = (draft.ampm ?? "am") === "am" ? "pm" : "am";
  if (action === "yes") draft.at = readTime(draft, zone).suggest;
  if (action === "week") draft.at = weekLater(readTime(draft, zone).when!);
  let notice = "";
  if (action === "change") {
    const form = edited(event.fields, draft);
    if (!pictureOK(form.picture)) { form.picture = draft.picture; notice = TEXT.badPicture; }
    Object.assign(draft, form, form.when ? { at: undefined, ampm: undefined } : { when: draft.when });
  }
  // Picking a zone sets the server's (core keeps it); When is read again in it, so 6 PM stays 6 PM.
  if (action === "zone" && value && await core.isStaff(guild, user)) {
    await core.setGeneral(guild, "timezone", value);
    if (value === "UTC") await ctx.kv.set(`announce:utc:${guild}`, true);
  }
  await updateDraft(ctx, guild, user, draft);
  await show(event, ctx, await preview(ctx, core, guild, Number(n), draft, user, notice));
}

/** The same wall-clock time a week later ("next friday": One week later). */
function weekLater(when: When): number {
  const p = zonedParts(when.at, when.zone);
  return zonedTime({ year: p.year, month: p.month, day: p.day + 7, hour: p.hour, minute: p.minute }, when.zone);
}

/** Save a post after readTime or validatePostTime. A refused immediate send removes its row; a busy one waits on a timer. */
export async function createPost(ctx: Ctx, core: AnnounceCore, guild: string, author: string, values: PostValues): Promise<CreatePostResult> {
  if (!pictureOK(values.picture)) return { ok: false, kind: "picture", text: TEXT.badPicture };
  if (!values.text.trim() || values.text.length > 3_000) return { ok: false, kind: "text", text: TEXT.badText };
  const settings = await core.settings(guild);
  const { when } = values;
  const check = await checkChannel(ctx, core, guild, values.channel);
  if (!passes(check) && !(!when && check !== "busy" && values.channel === values.home)) return { ok: false, kind: "channel", text: checkLine(check, values.channel), problem: check };
  if ((await countRows(ctx, "select count(*) as n from announce_posts where guild_id = ? and state in ('scheduled', 'paused')", guild)) >= LIMITS.posts) return { ok: false, kind: "limit", text: named(core, TEXT.tooManyPosts) };
  const repeat = when?.repeat ?? null;
  const stamp = Date.now();
  const id = await insertRow(ctx, "announce_posts", guild, {
    channel_id: values.channel, home_channel_id: values.home ?? values.channel, author_id: author, title: values.title, body: values.text, picture: values.picture,
    rule: repeat ? JSON.stringify(repeat) : null, zone: when?.zone ?? values.zone, next_at: when?.at ?? stamp, state: "scheduled", created_at: stamp, updated_at: stamp,
    ping_list: settings.pingList && (values.ping_list ?? !repeat) ? 1 : 0, ping_role: pingRoleOf(settings) && (values.ping_role ?? !repeat) ? 1 : 0,
  });
  const post = (await getRow<PostRow>(ctx, "announce_posts", guild, id))!;
  if (when) {
    await setPostTimer(core, guild, id, when.at);
    return { ok: true, kind: "scheduled", id, at: when.at };
  }
  const sent = await sendPost(ctx, core, post, stamp);
  if (!sent.ok) {
    if (sent.problem === "busy") {
      const retry = Date.now() + 60_000;
      await patch(ctx, "announce_posts", guild, id, { retry_at: retry, retry_for: stamp });
      await setPostTimer(core, guild, id, retry, { at: stamp, retry });
      return { ok: true, kind: "queued", id, at: retry };
    }
    await deleteRow(ctx, "announce_posts", guild, id);
    await core.problem(guild, `post-${id}`, null);
    return { ok: false, kind: "send", text: sent.text, problem: sent.problem };
  }
  await recordSent(ctx, core, post, sent.id);
  return { ok: true, kind: "posted", id, messageId: sent.id };
}

/** Schedule it, or Post now: parse the typed time, then render the shared save's answer on the preview. */
async function save(event: InteractionEvent, ctx: Ctx, core: AnnounceCore, n: number, draft: PostDraft): Promise<void> {
  const guild = event.guild!;
  if (!pictureOK(draft.picture)) return void (await ctx.reply(panel(TEXT.badPicture)));
  const zone = await core.timezone(guild);
  const { when, error } = readTime(draft, zone);
  const again = async (notice = "") => void (await show(event, ctx, await preview(ctx, core, guild, n, draft, event.user.id, notice)));
  if (error) {
    await checkChannel(ctx, core, guild, draft.channel);
    return again();
  }
  const result = await createPost(ctx, core, guild, event.user.id, {
    channel: draft.channel, home: draft.home, title: draft.title, text: draft.text, picture: draft.picture,
    when, zone, ping_list: draft.ping, ping_role: draft.role,
  });
  if (!result.ok) {
    if (result.kind === "picture") return void (await ctx.reply(panel(result.text)));
    return again(result.kind === "channel" ? "" : result.kind === "send" ? `⚠️ ${result.text}` : result.text);
  }
  await updateDraft(ctx, guild, event.user.id, null);
  const where = channelMention(draft.channel);
  if (result.kind === "posted") return void (await show(event, ctx, panel(say(TEXT.posted, { channel: where, link: jump(guild, draft.channel, result.messageId) }), [], COLORS.good)));
  await show(event, ctx, panel(say(named(core, TEXT.scheduled), { id: result.id, channel: where, when: `${timestamp(result.at, "F")} (${timestamp(result.at, "R")})` }), [], result.kind === "scheduled" ? COLORS.good : COLORS.muted));
}
