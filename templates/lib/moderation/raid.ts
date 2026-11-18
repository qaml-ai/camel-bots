// Raids. Raid mode is core's, shared with verification and welcome (core.raid); moderation starts it from what it sees
// (the same text from many accounts, a burst of new accounts posting, mass mentions from many, a join flood) and does
// its part while it's on, whoever started it: it times out the accounts that sent the raid's message and deletes
// their last 10 minutes (holding back near camel's breaker, where Ban does the cleanup), holds new accounts that join
// (a 1-hour timeout, renewed, lifted at the end), sends no notes or DMs, and keeps one live raid card in Mod alerts.
// It does not lock channels (that needs Manage Channels and Manage Roles): the card says how to lock by hand meanwhile.
// Ending raid mode and banning the raiders are plain functions (endRaid, banRaiders: see staff.ts), which take no
// Discord event; the raid card's buttons call them.
import type { Ctx, Embed, InteractionEvent, MemberEvent, Row } from "camel-bots";
import { COLORS, privately, type Events } from "../core/index.ts";
import { BREAKER, RAID } from "./config.ts";
import { RAID_TEXT, REPLY } from "./copy.ts";
import { readServer, type Server } from "./server.ts";
import { hasLinkOrMention, letterCount, youngerThan } from "./checks.ts";
import { exempt, mayDo } from "./exempt.ts";
import { auditReason, byChannel, deleteMessages, removeMember } from "./act.ts";
import { alertsChannel, pingLine } from "./cases.ts";
import { messagesOf } from "./store.ts";
import type { Caught } from "./respond.ts";
import type { ModCore, ModSettings } from "./settings.ts";
import { notStaff, refuse, type Actor, type Refused, type Result } from "./staff.ts";

interface RaidRow {
  raid_id: number; started_at: number; last_sign_at: number; ends_at: number; by: string; signs: string; counts: string;
  raiders: string; held: string; card_id: string; card_channel: string; state: string;
}
type Sender = { user_id: string; user_name: string; newcomer: number };
/**
 * `ends`: when each timeout the raid set ends, by member (a raider's day, a held account's hour), so its lift takes only
 * that one. `ban`: how many of the raiders are asked to be banned (the first of them). `stopped`: core's words when
 * Camel's app's limit stopped its last ban; those it stopped are left to ban again. `capped`: the limit stopped one of
 * its bans, so the card says how many are left to ban from then on, after a later ban goes too.
 */
type Counts = { deleted: number; timedOut: number; held: number; banned: number; ban: number; left?: boolean; stopped?: string; capped?: boolean; ends?: Record<string, number> };

/**
 * How many accounts the card and the page say are left to ban (RAID_TEXT.done's `left`): once Camel's app's limit
 * stopped one of the raid's bans, while any are left; else null ("Banned 3 of 5").
 */
export function leftToBan(counts: { stopped?: string; capped?: boolean }, left: number): number | null {
  return (counts.capped || counts.stopped !== undefined) && left > 0 ? left : null;
}

/** A raid of the server's: `id`, or (0) its latest. */
async function raidRow(ctx: Ctx, guild: string, id: number): Promise<RaidRow | null> {
  const [row] = await ctx.sql.query<RaidRow>("select raid_id, started_at, last_sign_at, ends_at, by, signs, counts, raiders, held, card_id, card_channel, state from moderation_raids where guild_id = ? and (raid_id = ? or ? = 0) order by raid_id desc limit 1", guild, id, id);
  return row ?? null;
}

/**
 * A timeout of the raid's that Discord took (`id`: its raid, 0 the latest): when it ends, kept by member, so its lift at
 * the raid's end takes only that one, by timeoutStillOn's rule (raidTimeoutEnd).
 */
export async function noteRaidTimeout(ctx: Ctx, guild: string, id: number, user: string, until: number): Promise<void> {
  const row = await raidRow(ctx, guild, id);
  if (!row) return;
  const counts = JSON.parse(row.counts) as Counts;
  await ctx.sql.exec("update moderation_raids set counts = ? where guild_id = ? and raid_id = ?", JSON.stringify({ ...counts, ends: { ...counts.ends, [user]: until } }), guild, row.raid_id);
}

/** When the raid's own timeout of a member ends, as noteRaidTimeout kept it (0: it set none). */
export async function raidTimeoutEnd(ctx: Ctx, guild: string, id: number, user: string): Promise<number> {
  const row = await raidRow(ctx, guild, id);
  return row ? (JSON.parse(row.counts) as Counts).ends?.[user] ?? 0 : 0;
}

/**
 * For a message that could be part of a raid: one query over the last minute, and raid mode started (or kept on) on a
 * sign. True when the raid's cleanup deleted this very message. The same text counts only when new accounts (younger
 * than the "New account" setting) are among its senders: a crowd of members wishing someone a happy birthday is no
 * raid, nor are five "hi"s: it needs a link, invite or mention, or 20 letters.
 */
export async function raidSigns(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, message: Caught, now: { key: string; hit: string; raid: unknown }): Promise<boolean> {
  const guild = server.guild, user = message.user.id;
  const [row] = await ctx.sql.query<{ same: number; fresh: number; posters: number; mentioners: number }>(
    `select count(distinct case when text_key = ? then user_id end) as same, count(distinct case when text_key = ? and young = 1 then user_id end) as fresh,
       count(distinct case when young = 1 and first = 1 then user_id end) as posters, count(distinct case when hit = 'mentions' then user_id end) as mentioners
     from moderation_messages where guild_id = ? and at > ? and user_id != ?`,
    now.key, now.key, guild, Date.now() - RAID.windowMs, user);
  if (!row) return false;
  const same = row.same + 1, fresh = row.fresh + (message.young ? 1 : 0);
  const signs: Array<{ text: string; times: number }> = [];
  const sameText = same >= RAID.same && fresh >= RAID.sameFresh && (letterCount(message.text) >= RAID.sameLetters || hasLinkOrMention(message.text));
  if (sameText) signs.push({ text: RAID_TEXT.signs.same(same), times: same / RAID.same });
  if (message.young && message.first && row.posters + 1 >= RAID.newPosters) signs.push({ text: RAID_TEXT.signs.newPosters(row.posters + 1), times: (row.posters + 1) / RAID.newPosters });
  if (now.hit === "mentions" && row.mentioners + 1 >= RAID.mentioners) signs.push({ text: RAID_TEXT.signs.mentions(row.mentioners + 1), times: (row.mentioners + 1) / RAID.mentioners });
  if (!signs.length) return false;
  await sign(ctx, core, server, settings, signs.map(found => found.text).join(" "), Math.max(...signs.map(found => found.times)));
  return sameText && settings.raid === "act" ? punishRaiders(ctx, core, server, settings, now.key, message) : false;
}

/** Save a raid's counts and raiders and have its card drawn again soon. */
async function saveRaid(ctx: Ctx, core: ModCore, guild: string, id: number, counts: Counts, raiders: readonly string[]): Promise<void> {
  await ctx.sql.exec("update moderation_raids set counts = ?, raiders = ? where guild_id = ? and raid_id = ?", JSON.stringify(counts), JSON.stringify(raiders), guild, id);
  await editSoon(core, guild, id);
}

/** A sign's sentence with its numbers taken out: each kind of sign (joins, same text, new posters, mentions) has one. */
const numbersOut = (sentence: string) => sentence.replace(/\d+/g, "#");
const SIGN_KINDS: readonly string[] = Object.values(RAID_TEXT.signs).map(words => numbersOut((words as (n: number, usual: number) => string)(0, 0)));

/**
 * A raid's signs, one sentence a line: one line for each kind of sign, the newer in place of the older ("12 new
 * accounts joined…" replaces "11 new accounts joined…"), and any other sentence (another module's reason) once; the
 * last five. `stored` is the row's, newline-joined (a line from before kinds were kept may hold several signs), and
 * `text` the new sign's (several kinds, joined with spaces).
 */
export function signLines(stored: string, text = ""): string[] {
  const keys: string[] = [], lines: string[] = [];
  for (const sentence of [...stored.split("\n"), text].flatMap(line => line.split(/(?<=\.)\s+/))) {
    const said = sentence.trim();
    if (!said) continue;
    const key = SIGN_KINDS.includes(numbersOut(said)) ? numbersOut(said) : said;
    const at = keys.indexOf(key);
    if (at >= 0) lines[at] = said;
    else { keys.push(key); lines.push(said); }
  }
  return lines.slice(-5);
}

/** A sign: raid mode starts (or stays on 15 minutes more); twice the line starts it even within the hour after staff ended one. */
async function sign(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, text: string, times: number): Promise<void> {
  const guild = server.guild;
  const started = await core.raid.start(guild, { by: "moderation", reason: text, ms: RAID.quietMs, force: times >= 2 });
  if (started === "held") return;
  const row = await raidRow(ctx, guild, 0);
  if (row && row.state === "on" && row.started_at > Date.now() - RAID.maxMs) {
    const signs = signLines(row.signs, text).join("\n");
    await ctx.sql.exec("update moderation_raids set last_sign_at = ?, ends_at = ?, signs = ? where guild_id = ? and raid_id = ?", Date.now(), Date.now() + RAID.quietMs, signs, guild, row.raid_id);
    await editSoon(core, guild, row.raid_id);
  }
}

/**
 * The new accounts (or first-time posters) who sent the raid's message: timed out for a day, their last 10 minutes
 * deleted (bundled per channel). Never the owner, staff, trusted roles or established members: those are let be, so
 * a moderator who repeated the text isn't deleted. True when this message was deleted.
 */
async function punishRaiders(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, key: string, message: Caught): Promise<boolean> {
  const guild = server.guild;
  const row = await raidRow(ctx, guild, 0);
  if (!row || row.state !== "on") return false;
  // `newcomer`: a new account on its first messages here, who is let be only if staff (as letBe does, it isn't looked up).
  const senders = await ctx.sql.query<Sender>(
    "select user_id, user_name, max(young * first) as newcomer from moderation_messages where guild_id = ? and text_key = ? and at > ? group by user_id having max(young) = 1 or max(first) = 1", guild, key, Date.now() - RAID.windowMs);
  const raiders = new Set(JSON.parse(row.raiders) as string[]);
  const fresh: Sender[] = [];
  const you: Sender = { user_id: message.user.id, user_name: message.user.name, newcomer: message.young && message.first ? 1 : 0 };
  for (const sender of message.young || message.first ? [...senders, you] : senders) {
    if (raiders.has(sender.user_id) || fresh.some(found => found.user_id === sender.user_id) || (!sender.newcomer && (await exempt(ctx, core, server, settings, sender.user_id)))) continue;
    fresh.push(sender);
  }
  if (!fresh.length) return false;
  const counts = JSON.parse(row.counts) as Counts;
  // Their last 10 minutes, all of them in one bulk delete per channel (this message isn't in the cache yet).
  const messages = fresh.some(sender => sender.user_id === message.user.id) ? [{ channel_id: message.channel, message_id: message.id }] : [];
  for (const sender of fresh) {
    raiders.add(sender.user_id);
    messages.push(...(await messagesOf(ctx, guild, sender.user_id, Date.now() - RAID.cleanMs)));
  }
  const { deleted, done, refusals } = await deleteMessages(ctx, server, byChannel(messages), auditReason("Raid", null), "raid");
  counts.deleted += deleted;
  if ([...refusals.values()].some(refusal => refusal.why === "held")) counts.left = true;
  await core.queue.add(guild, "timeout", fresh.map(sender => ({ user: sender.user_id, ms: RAID.timeoutMs, reason: "Raid: sent the raid's message", raid: row.raid_id })), "moderation");
  counts.timedOut += fresh.length;
  await saveRaid(ctx, core, guild, row.raid_id, counts, [...raiders]);
  return done.has(message.id);
}

/**
 * A new account that broke a rule while raid mode was on, whose message the response deleted: a raider on the card
 * too (so Ban the N spam accounts shows). True when the raid had it already, so it is timed out already.
 */
export async function noteRaider(ctx: Ctx, core: ModCore, guild: string, user: string, deleted: boolean): Promise<boolean> {
  const row = await raidRow(ctx, guild, 0);
  if (!row || row.state !== "on") return false;
  const raiders = JSON.parse(row.raiders) as string[];
  const known = raiders.includes(user);
  const counts = JSON.parse(row.counts) as Counts;
  if (!known) { raiders.push(user); counts.timedOut++; }
  if (deleted) counts.deleted++;
  await saveRaid(ctx, core, guild, row.raid_id, counts, raiders);
  return known;
}

/** A join: counted (the join flood sign), and in raid mode a new account is held (a 1-hour timeout, renewed until it ends). */
export async function onJoin(event: MemberEvent, ctx: Ctx, core: ModCore, settings: ModSettings): Promise<void> {
  if (event.action !== "join" || event.member.bot || settings.raid === "off") return;
  const guild = event.guild, now = Date.now();
  await ctx.sql.exec("insert into moderation_joins (guild_id, at, user_id) values (?, ?, ?) on conflict do nothing", guild, now, event.user.id);
  await ctx.sql.exec("insert into moderation_join_days (guild_id, day, joins) values (?, ?, 1) on conflict (guild_id, day) do update set joins = joins + 1", guild, new Date(now).toISOString().slice(0, 10));
  const [row] = await ctx.sql.query<{ minute: number; week: number | null }>(
    "select (select count(*) from moderation_joins where guild_id = ? and at > ?) as minute, (select sum(joins) from moderation_join_days where guild_id = ? and day >= ?) as week",
    guild, now - 60_000, guild, new Date(now - 7 * 86_400_000).toISOString().slice(0, 10));
  const usual = Math.max(1, Math.round((row?.week ?? 0) / (7 * 1440)));
  const server = await readServer(ctx, guild);
  if ((row?.minute ?? 0) >= settings.raidJoins && (row?.minute ?? 0) >= RAID.joinsTimesUsual * usual) {
    await sign(ctx, core, server, settings, RAID_TEXT.signs.joins(row!.minute, Math.max(0, Math.round((row?.week ?? 0) / (7 * 1440)))), row!.minute / settings.raidJoins);
  }
  if (settings.raid === "act" && youngerThan(event.user.id, settings.newAccount) && (await core.raid.get(guild))) await hold(ctx, core, guild, [event.user.id]);
}

/** The timeouts that hold new accounts for an hour (renewed until raid mode ends), each the raid's (`raid`: its end is kept). */
const holds = (users: readonly string[], raid: number) => users.map(user => ({ user, ms: RAID.holdMs, reason: "Raid: holding new accounts until it ends", raid }));

async function hold(ctx: Ctx, core: ModCore, guild: string, users: string[]): Promise<void> {
  const row = await raidRow(ctx, guild, 0);
  if (!row || row.state !== "on") return;
  const held = [...new Set([...(JSON.parse(row.held) as string[]), ...users])];
  const counts = { ...(JSON.parse(row.counts) as Counts), held: held.length };
  await ctx.sql.exec("update moderation_raids set held = ?, counts = ? where guild_id = ? and raid_id = ?", JSON.stringify(held), JSON.stringify(counts), guild, row.raid_id);
  await core.queue.add(guild, "timeout", holds(users, row.raid_id), "moderation");
  await core.timers.set({ guild, kind: "raid:renew", key: String(row.raid_id), when: RAID.holdMs - 10 * 60_000, sooner: true });
  await editSoon(core, guild, row.raid_id);
}

/** The holds' renewal timer: held again while raid mode lasts. */
export async function renewHolds(ctx: Ctx, core: ModCore, guild: string): Promise<void> {
  const row = await raidRow(ctx, guild, 0);
  if (!row || row.state !== "on" || !(await core.raid.get(guild))) return;
  const held = JSON.parse(row.held) as string[];
  if (held.length) await core.queue.add(guild, "timeout", holds(held, row.raid_id), "moderation");
  await core.timers.set({ guild, kind: "raid:renew", key: String(row.raid_id), when: RAID.holdMs - 10 * 60_000 });
}

// ── On the bus: raid mode started or ended (by any module) ──

export async function onRaidStarted(data: Events["raid:started"], ctx: Ctx, core: ModCore): Promise<void> {
  const guild = data.guild;
  const settings = await core.settings(guild);
  if (settings.raid === "off") return;
  const [last] = await ctx.sql.query<{ n: number | null }>("select max(raid_id) as n from moderation_raids where guild_id = ?", guild);
  const id = (last?.n ?? 0) + 1;
  const counts: Counts = { deleted: 0, timedOut: 0, held: 0, banned: 0, ban: 0 };
  await ctx.sql.exec("insert into moderation_raids (guild_id, raid_id, started_at, last_sign_at, ends_at, by, signs, counts) values (?, ?, ?, ?, ?, ?, ?, ?)",
    guild, id, data.since, data.since, data.until, data.by, signLines(data.reason).join("\n"), JSON.stringify(counts));
  const server = await readServer(ctx, guild);
  const channel = await alertsChannel(ctx, core, server, settings);
  const row = (await raidRow(ctx, guild, 0))!;
  const content = await pingLine(ctx, server, settings);
  const sent = await core.post({ guild, channel, purpose: "raid" }, { ...(content ? { content } : {}), ...raidCard(row) });
  if (sent.ok) await ctx.sql.exec("update moderation_raids set card_id = ?, card_channel = ? where guild_id = ? and raid_id = ?", sent.id, channel ?? "", guild, id);
}

export async function onRaidEnded(data: Events["raid:ended"], ctx: Ctx, core: ModCore): Promise<void> {
  const row = await raidRow(ctx, data.guild, 0);
  if (!row || row.state !== "on") return;
  await ctx.sql.exec("update moderation_raids set state = ?, by = ? where guild_id = ? and raid_id = ?", data.quiet ? "quiet" : "ended", data.quiet ? row.by : data.by, data.guild, row.raid_id);
  const held = JSON.parse(row.held) as string[];
  // `raid`: only the hold that is still the raid's own is lifted; one staff set or changed since stays (runJob).
  if (held.length) await core.queue.add(data.guild, "timeout", held.map(user => ({ user, ms: 0, reason: "Raid mode ended", raid: row.raid_id })), "moderation");
  await core.timers.cancel({ guild: data.guild, kind: "raid:renew", key: String(row.raid_id) });
  await editCard(ctx, core, data.guild, row.raid_id);
}

// ── The raid card ──

function raidCard(row: RaidRow, options: { ended?: string; waiting?: number } = {}): { embeds: Embed[]; components: Row[] } {
  const { ended, waiting = 0 } = options;
  const counts = JSON.parse(row.counts) as Counts;
  const raiders = (JSON.parse(row.raiders) as string[]).length - counts.ban;
  const by = row.by === "moderation" ? "" : row.by;
  const signs = signLines(row.signs).join(" ");
  const after = [counts.stopped ?? "", counts.left ? RAID_TEXT.banLeft : "", waiting ? RAID_TEXT.waiting(waiting) : ""].filter(Boolean);
  const done = RAID_TEXT.done(counts.deleted, counts.timedOut, counts.held, counts.banned, counts.ban, leftToBan(counts, raiders));
  const fields = [
    { name: RAID_TEXT.modeField, value: ended ?? RAID_TEXT.modeOn(row.ends_at) },
    { name: RAID_TEXT.doneField, value: after.length ? `${done}. ${after.join(" ")}` : done },
    { name: RAID_TEXT.elseField, value: [RAID_TEXT.pause, RAID_TEXT.lockByHand].join(" ") },
  ];
  const description = by ? RAID_TEXT.startedBy(/^\d+$/.test(by) ? `<@${by}>` : by, signs) : RAID_TEXT.started(row.started_at, signs);
  const embed: Embed = { title: RAID_TEXT.title, description, color: ended ? COLORS.muted : COLORS.bad, fields };
  if (ended) return { embeds: [embed], components: [] };
  const id = row.raid_id;
  const components: Row[] = [{ type: "row", components: [
    { type: "button", customId: `moderation:raid:end:${id}`, label: RAID_TEXT.end, style: "secondary" },
    { type: "button", customId: `moderation:raid:not:${id}`, label: RAID_TEXT.notARaid, style: "secondary" },
  ] }];
  if (raiders) components.push({ type: "row", components: [{ type: "button", customId: `moderation:raid:ban:${id}`, label: RAID_TEXT.ban(raiders), style: "danger" }] });
  return { embeds: [embed], components };
}

/** Edit the raid card within 10 seconds (one edit for a burst of changes). */
const editSoon = (core: ModCore, guild: string, id: number) => core.timers.set({ guild, kind: "raidcard", key: String(id), when: RAID.editMs, sooner: true });

/** How a raid that is over ended, as its card says it: by itself, as not a raid, or ended by someone (a person, or a module by its name). */
const endedLine = (row: RaidRow) => row.state === "quiet" ? RAID_TEXT.endedQuiet : row.state === "not" ? RAID_TEXT.notRaid(`<@${row.by}>`) : RAID_TEXT.ended(/^\d+$/.test(row.by) ? `<@${row.by}>` : row.by);

export async function editCard(ctx: Ctx, core: ModCore, guild: string, id: number): Promise<void> {
  const row = await raidRow(ctx, guild, id);
  if (!row?.card_id) return;
  const ended = row.state === "on" ? undefined : endedLine(row);
  const waiting = row.state === "on" ? await core.queue.pending(guild, "timeout") : 0;
  try { await ctx.discord.edit(row.card_id, raidCard(row, { ended, waiting }), row.card_channel); } catch (error) { console.log(`[moderation] couldn't edit the raid card: ${(error as Error).message}`); }
}

const RAID_GONE = "That raid is gone.";

/** A raid action's first checks: the person is staff here, and the raid is this server's. */
async function raidFor(ctx: Ctx, core: ModCore, guild: string, by: Actor, id: number): Promise<RaidRow | Refused> {
  const stop = await notStaff(ctx, core, guild, by.id);
  if (stop) return stop;
  return (id > 0 ? await raidRow(ctx, guild, id) : null) ?? refuse("gone", RAID_GONE);
}

/** End raid mode (`not`: it wasn't a raid, so the raiders' timeouts are lifted too). The raid card is drawn ended. */
export async function endRaid(ctx: Ctx, core: ModCore, guild: string, by: Actor, id: number, not = false): Promise<Result> {
  const row = await raidFor(ctx, core, guild, by, id);
  if ("ok" in row) return row;
  // A raid already over says so first, whoever asks. Not a raid lifts the raiders' timeouts, which takes Timeout
  // Members, as setting one does.
  if (row.state !== "on") return refuse("handled", endedLine(row));
  if (not && !(await mayDo(ctx, await readServer(ctx, guild), by.id, "timeout"))) return refuse("permission", REPLY.noPermission("Timeout Members", "lift timeouts"));
  await core.raid.end(guild, by.id);
  if (not) {
    await ctx.sql.exec("update moderation_raids set state = 'not', by = ? where guild_id = ? and raid_id = ?", by.id, guild, id);
    const raiders = JSON.parse(row.raiders) as string[];
    // `raid`: only the timeout that is still the raid's own is lifted; one staff set or changed since stays (runJob).
    if (raiders.length) await core.queue.add(guild, "timeout", raiders.map(user => ({ user, ms: 0, reason: "Not a raid", raid: id })), "moderation");
  }
  await editCard(ctx, core, guild, id);
  return { ok: true, text: not ? RAID_TEXT.notRaid("You") : RAID_TEXT.ended("you") };
}

/** The raiders a Ban would take. It needs the person's own Ban Members, as a card's Ban does; those already asked for are queued once. */
async function raidersLeft(ctx: Ctx, core: ModCore, guild: string, by: Actor, id: number): Promise<Refused | { counts: Counts; raiders: string[]; left: string[] }> {
  const row = await raidFor(ctx, core, guild, by, id);
  if ("ok" in row) return row;
  if (!(await mayDo(ctx, await readServer(ctx, guild), by.id, "ban"))) return refuse("permission", REPLY.noPermission("Ban Members", "ban"));
  const raiders = JSON.parse(row.raiders) as string[];
  const counts = JSON.parse(row.counts) as Counts;
  const left = raiders.slice(counts.ban);
  return left.length ? { counts, raiders, left } : refuse("handled", RAID_TEXT.alreadyBanning);
}

/**
 * Ban a raid's spam accounts (the card's Ban, once it's confirmed): queued, and the raid card counts them as they go.
 * `most`: no more than its question counted (the page's window), the first caught first; those caught since wait for
 * the next press. There is no refusal for them: in a live raid more keep coming.
 */
export async function banRaiders(ctx: Ctx, core: ModCore, guild: string, by: Actor, id: number, most = Infinity): Promise<Result<{ banning: number }>> {
  const found = await raidersLeft(ctx, core, guild, by, id);
  if ("ok" in found) return found;
  const { counts, raiders, left } = found;
  const banning = left.slice(0, most);
  counts.ban = (counts.ban || 0) + banning.length;
  await saveRaid(ctx, core, guild, id, counts, raiders);
  await core.queue.add(guild, "raidban", banning.map(user => ({ user, raid: id, by: by.name })), "moderation");
  return { ok: true, text: `Banning ${banning.length}. The raid card counts them as they go.`, banning: banning.length };
}

/** The raid card's buttons: End raid mode, Not a raid, and Ban (which asks first: Ban them, or Cancel). */
export async function raidButton(event: InteractionEvent, ctx: Ctx, core: ModCore, action: string, id: number): Promise<void> {
  const guild = event.guild!;
  const by = { id: event.user.id, name: event.user.name };
  if (action === "end" || action === "not") return void (await ctx.reply(privately((await endRaid(ctx, core, guild, by, id, action === "not")).text)));
  if (action === "banyes") return void (await ctx.reply(privately((await banRaiders(ctx, core, guild, by, id)).text)));
  if (action === "ban") {
    const found = await raidersLeft(ctx, core, guild, by, id);
    if ("ok" in found) return void (await ctx.reply(privately(found.text)));
    return void (await ctx.reply({ content: RAID_TEXT.banConfirm(found.left.length), ephemeral: true, components: [{ type: "row", components: [
      { type: "button", customId: `moderation:raid:banyes:${id}`, label: RAID_TEXT.banThem, style: "danger" },
      { type: "button", customId: "moderation:raid:cancel:0", label: RAID_TEXT.cancel, style: "secondary" },
    ] }] }));
  }
  // Cancel, on that question (it names no raid: the server's latest).
  const stop = await notStaff(ctx, core, guild, by.id);
  if (stop) return void (await ctx.reply(privately(stop.text)));
  if (action === "cancel") await ctx.reply(privately((await raidRow(ctx, guild, id)) ? "Nothing was banned." : RAID_GONE));
}

/**
 * One queued raid ban: paced under camel's 20 in 10 minutes, deleting their last day (one count each, not per message).
 * One Camel's app's limit stopped is left to ban again (first among those left, so Ban the N spam accounts counts it),
 * and the card says how many went and how many are left, with core's words until a ban goes again (leftToBan).
 */
export async function raidBanJob(ctx: Ctx, core: ModCore, server: Server, data: { user: string; raid: number; by: string }): Promise<void> {
  const refused = await removeMember(ctx, server, "ban", { id: data.user, name: "a raider" }, auditReason("Raid spam account", data.by), { deleteSeconds: 86_400, limit: BREAKER.queuedRemovals });
  if (refused?.why === "held" || refused?.why === "rate" || refused?.why === "busy") throw new Error(`slow down: ${refused.text}`);
  if (refused && refused.why !== "camelApp") return;
  const [row] = await ctx.sql.query<{ counts: string; raiders: string }>("select counts, raiders from moderation_raids where guild_id = ? and raid_id = ?", server.guild, data.raid);
  const counts = { ...(JSON.parse(row?.counts ?? "{}") as Counts) };
  let raiders = JSON.parse(row?.raiders ?? "[]") as string[];
  if (!refused) {
    counts.banned = (counts.banned ?? 0) + 1;
    delete counts.stopped;
  } else {
    // The first `ban` raiders are those asked for: this one moves to just after them, and they are one fewer.
    const at = raiders.indexOf(data.user), asked = counts.ban || 0;
    if (at >= 0 && at < asked) {
      raiders = [...raiders.slice(0, at), ...raiders.slice(at + 1, asked), data.user, ...raiders.slice(asked)];
      counts.ban = asked - 1;
    }
    counts.stopped = refused.text;
    counts.capped = true;
  }
  await saveRaid(ctx, core, server.guild, data.raid, counts, raiders);
}
