// Cases and their cards. A case is one record of something done to a member (by the bot or staff), numbered per server;
// its card is a staff-only embed in Mod alerts with buttons. One case, one card; a member's next removals within 5
// minutes go onto their open card. Removal cards stop at 30 an hour and Unsure cards at 20 (the rest go into the hourly
// summary, where Put one back can still undo them); urgent, safety, raid and staff cards, and long timeouts, never wait.
// The first card makes a private #mod-alerts when no channel is set.
import { offerAppeal } from "./appeal-inbox.ts";
import type { Button, Ctx, Embed, Row } from "camel-bots";
import { COLORS, channelMention, fitText, isBusy, joinList, plural, userMention, zonedParts } from "../core/index.ts";
import { CARDS_PER_HOUR, MERGE_MS, PINGS_MAX, SPOILERED, UNSURE_PER_HOUR } from "./config.ts";
import { CARD, INTRO, PINGS, REPLY, RESPONSES, lengthWords, quoted } from "./copy.ts";
import { countHour, hourCount, pingList, rowOf, saveRow, type Server } from "./server.ts";
import { auditReason, removeMember, tell, timeoutMember, type Refusal } from "./act.ts";
import { mayDo } from "./exempt.ts";
import type { ModCore, ModSettings } from "./settings.ts";

export interface Case {
  guild_id: string; case_id: number; user_id: string; user_name: string; user_avatar: string; kind: string; rule_id: string;
  strikes: number; cleared: number; by_id: string; by_name: string; reason: string; channel_id: string;
  message_id: string; reply_to: string; text: string; files: string; score: number; status: string; card_id: string;
  card_channel: string; card_case: number; summed: number; appeal: string; timed_out_until: number;
  notes: string; at: number; handled_by: string;
}
export type NewCase = Partial<Case> & { user_id: string; kind: string };

const COLUMNS = ["user_id", "user_name", "user_avatar", "kind", "rule_id", "strikes", "by_id", "by_name", "reason", "channel_id", "message_id", "reply_to", "text", "files", "score", "status", "summed", "timed_out_until", "at"] as const;

/** Keep a case, numbered after the server's last: its number. */
export async function newCase(ctx: Ctx, guild: string, fields: NewCase, core?: ModCore): Promise<number> {
  const values = COLUMNS.map(column => (fields as Record<string, unknown>)[column] ?? (column === "at" ? Date.now() : column === "status" ? "open" : ["strikes", "score", "summed", "timed_out_until"].includes(column) ? 0 : "")) as Array<string | number>;
  const [row] = await ctx.sql.query<{ case_id: number }>(
    `insert into moderation_cases (guild_id, case_id, user_id, user_name, user_avatar, kind, rule_id, strikes, by_id, by_name, reason, channel_id, message_id, reply_to, text, files, score, status, summed, timed_out_until, at)
     select ?, coalesce(max(case_id), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? from moderation_cases where guild_id = ? returning case_id`,
    guild, ...values, guild);
  if (core?.storage === "server") await offerAppeal(ctx, guild, row!.case_id, String(fields.user_id), Number(fields.at ?? Date.now()));
  return row!.case_id;
}

export async function getCase(ctx: Ctx, guild: string, id: number): Promise<Case | null> {
  const [row] = await ctx.sql.query<Case>("select * from moderation_cases where guild_id = ? and case_id = ?", guild, id);
  return row ?? null;
}

/** A card's cases: the one it was posted for and those merged into it. */
export async function cardCases(ctx: Ctx, guild: string, id: number): Promise<Case[]> {
  return ctx.sql.query<Case>("select * from moderation_cases where guild_id = ? and (case_id = ? or card_case = ?) order by case_id", guild, id, id);
}

/**
 * Whether a case is still as its card shows it open, so Undo can take it back: not undone (put back alone, say), and
 * its appeal neither kept nor accepted. Undo of a card leaves its other cases that aren't as they were.
 */
export const openOnCard = (c: Pick<Case, "status">) => c.status === "open" || c.status === "right";

/** Mark a case handled, only while it's in one of `from` (one statement: a second press finds it handled). */
export async function handle(ctx: Ctx, guild: string, ids: readonly number[], from: readonly string[], to: string, by: string): Promise<number> {
  const { changes } = await ctx.sql.exec(
    "update moderation_cases set status = ?, handled_by = ? where guild_id = ? and case_id in (select value from json_each(?)) and status in (select value from json_each(?))",
    to, by, guild, JSON.stringify(ids), JSON.stringify(from));
  return changes;
}

/** A refusal in words for whoever pressed: a wait is theirs to try again (nothing else will), the rest says why. */
export const refusedWords = (refused: Refusal, retry: string) => (refused.why === "busy" || refused.why === "rate" ? `${REPLY.wait} ${retry}` : refused.text);

/**
 * Lift the ban a strike's step made, when the strike is undone (the ban's case is kept in the strike's notes). True when
 * it was lifted (or wasn't there); false when there was none, or someone handled it first; else why the ban stays, with
 * its case as it was (unbanning takes the presser's own Ban Members, as the card's Ban does).
 */
export async function liftStepBan(ctx: Ctx, core: ModCore, server: Server, strike: Case, by: { id: string; name: string }, to: string): Promise<boolean | string> {
  // Only a ban that still stands is the step's to lift: one a newer ban or unban changed since is that case's.
  const ban = strike.kind === "ban" ? null : (await banStates(ctx, server.guild, [strike]))(strike);
  if (!ban?.standing || !(await handle(ctx, server.guild, [ban.id], ["right"], to, by.id))) return false;
  const may = await mayDo(ctx, server, by.id, "ban");
  const refused = may ? await removeMember(ctx, server, "unban", { id: strike.user_id, name: strike.user_name }, auditReason("Undone", by.name, ban.id)) : null;
  if (may && (!refused || refused.why === "gone")) return true;
  await handle(ctx, server.guild, [ban.id], [to], "right", "");
  return REPLY.stillBanned(refused ? refusedWords(refused, `Use ${slash(core, "unban")} in a minute.`) : "Unbanning needs Ban Members.");
}

/** The case of the ban a strike's step made, as kept on the strike (0: none). banStates reads it only as this member's ban. */
const stepBanOf = (c: Pick<Case, "notes">) => (JSON.parse(c.notes || "{}") as Partial<CardNotes>).ban ?? 0;

/**
 * The ban an Undo or Accept of a case is about (banStates): its case, whether it still stands (what they would lift),
 * whether a newer ban or unban of the member replaced it (`lifted`, when the newest is an unban: "time", the bot's at
 * its time's end; "unban", anyone's), and (`kept`) whether a strike step's ban had its own appeal kept, so it holds
 * though the strike's Undo or Accept won't lift it.
 */
export interface BanState { id: number; standing: boolean; replaced: boolean; lifted: "time" | "unban" | null; kept: boolean }
type BanCase = Pick<Case, "notes" | "kind" | "case_id" | "user_id">;
/** A case's ban (null: it has none), from banStates. */
export type Bans = (c: BanCase) => BanState | null;

/**
 * The bans these cases are about, in one read: a ban's own case, or the ban a strike's step made, only while that case
 * is a ban of the same member in this server (a case Discord refused is dropped, and the server's next case reuses its
 * number). A ban is replaced once the member has a newer ban or unban here (by anyone: that case's now); until then it
 * stands, a step's ban while its case is a right call (kept on its own appeal, it holds and isn't the strike's).
 */
export async function banStates(ctx: Ctx, guild: string, cases: readonly BanCase[]): Promise<Bans> {
  const idOf = (c: BanCase) => (c.kind === "ban" ? c.case_id : stepBanOf(c));
  const ids = [...new Set(cases.map(idOf).filter(id => id > 0))];
  // With the member's newest ban or unban after it (n), if any: what replaced it.
  const rows = ids.length ? await ctx.sql.query<{ case_id: number; user_id: string; status: string; newer: string | null; newer_by: string | null }>(
    `select b.case_id, b.user_id, b.status, n.kind as newer, n.by_id as newer_by from moderation_cases b
     left join moderation_cases n on n.guild_id = b.guild_id and n.case_id = (select max(m.case_id) from moderation_cases m where m.guild_id = b.guild_id
       and m.user_id = b.user_id and m.case_id > b.case_id and m.kind in ('ban', 'discord-ban', 'unban', 'discord-unban'))
     where b.guild_id = ? and b.kind = 'ban' and b.case_id in (select value from json_each(?))`, guild, JSON.stringify(ids)) : [];
  const found = new Map(rows.map(row => [row.case_id, row]));
  return c => {
    const id = idOf(c), row = found.get(id);
    if (!row || row.user_id !== c.user_id) return null;
    const replaced = Boolean(row.newer);
    // Only banTimeUp writes an unban with no one on it.
    const lifted = row.newer === "unban" && !row.newer_by ? "time" : row.newer === "unban" || row.newer === "discord-unban" ? "unban" : null;
    return { id, replaced, lifted, standing: !replaced && (c.kind === "ban" || row.status === "right"), kept: !replaced && c.kind !== "ban" && row.status === "kept" };
  };
}

/**
 * Which of these members a ban of theirs stands on here now, in one read: their newest ban or unban is a ban (the
 * module's, or one in Discord) that wasn't undone or accepted since. An accepted appeal's words (appeals.ts) and the
 * page's Accept line for a kick go by it: never "join again" while banned.
 */
export async function bannedNow(ctx: Ctx, guild: string, users: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(users)];
  const rows = ids.length ? await ctx.sql.query<{ user_id: string; kind: string; status: string }>(
    `select user_id, kind, status from moderation_cases where guild_id = ? and case_id in (select max(case_id) from moderation_cases
       where guild_id = ? and user_id in (select value from json_each(?)) and kind in ('ban', 'discord-ban', 'unban', 'discord-unban') group by user_id)`,
    guild, guild, JSON.stringify(ids)) : [];
  return new Set(rows.filter(row => (row.kind === "ban" || row.kind === "discord-ban") && row.status !== "undone" && row.status !== "accepted").map(row => row.user_id));
}

/** Whether undoing or accepting a case lifts a ban: a ban's own case, or a strike whose step's ban, while it still stands (`bans`, from banStates). */
export const unbans = (c: BanCase, bans: Bans) => bans(c)?.standing === true;

/**
 * Undo's and Accept's refusal on a ban a newer case replaced, by what replaced it: after an unban (its time's end, or
 * anyone's) there is no ban to lift, and staff are never told to unban; a newer ban is that case's.
 */
export const replacedWords = (core: ModCore, ban: Pick<BanState, "lifted">) =>
  ban.lifted === "time" ? REPLY.banEnded : ban.lifted === "unban" ? REPLY.unbannedSince : REPLY.banReplaced(slash(core, "unban"));

/**
 * A ban's own case an unban replaced (its time's end, or anyone's): what its appeal asked for has happened, so Accept
 * closes the appeal, lifting nothing (Keep it is refused: nothing to keep). A ban a newer ban replaced is that case's.
 */
export const liftedSince = (c: Pick<Case, "kind">, ban: Pick<BanState, "lifted"> | null) => c.kind === "ban" && Boolean(ban?.lifted);

/** A member's timeout as Discord has it now (`until`: none when they have none, or aren't in the server). */
export type TimeoutNow = { until?: number };

/**
 * Their timeout now, read before anything that may lift one changes anything. Null when Discord didn't answer: the
 * caller refuses (REPLY.noAnswer), so nothing is lifted blind. A wait throws, as orNull's does.
 */
export async function timeoutNow(core: ModCore, guild: string, user: string): Promise<TimeoutNow | null> {
  try {
    return { until: (await core.member(guild, user))?.timedOutUntil };
  } catch (error) {
    if (isBusy(error)) throw error;
    return null;
  }
}

/** Whether a case's timeout needs that read: it was set and isn't over. */
export const timedOut = (c: Pick<Case, "timed_out_until">) => c.timed_out_until > Date.now();

/** Whether the timeout set for a case is still on and still theirs: not over, and nobody changed it since (Discord keeps it to the second). */
export function timeoutStillOn(c: Pick<Case, "timed_out_until">, now: TimeoutNow): boolean {
  if (!timedOut(c)) return false;
  return now.until === undefined || Math.abs(now.until - c.timed_out_until) < 60_000;
}

/**
 * Lift a timeout the bot set for a case, unless staff changed it since (then it's theirs to keep). True when lifted;
 * false when there was none to lift (or they left); else the words for staff when Discord refused, which never
 * say "time out" (a done answer names a refused timeout by those: dashboard.ts NOT_DONE).
 */
export async function liftOwnTimeout(ctx: Ctx, core: ModCore, server: Server, c: Case, by: { id: string; name: string }, now: TimeoutNow): Promise<boolean | string> {
  if (!timeoutStillOn(c, now)) return false;
  const refused = await timeoutMember(ctx, server.guild, { id: c.user_id, name: c.user_name }, 0, auditReason("Undone", by.name, c.case_id));
  if (!refused || refused.why === "gone") return !refused;
  return REPLY.timeoutStays(refused.why === "role" ? REPLY.botBelow : refused.why === "busy" || refused.why === "rate" ? `${REPLY.wait} ${REPLY.liftLater(slash(core, "timeout"))}`
    : refused.why === "breaker" ? refused.text : "");
}

/** A case for something Discord then refused to do: gone, so History never lists what didn't happen. */
export async function dropCase(ctx: Ctx, guild: string, id: number): Promise<void> {
  await ctx.sql.exec("delete from moderation_cases where guild_id = ? and case_id = ?", guild, id);
}

export async function setCaseNotes(ctx: Ctx, guild: string, id: number, notes: CardNotes): Promise<void> {
  await ctx.sql.exec("update moderation_cases set notes = ? where guild_id = ? and case_id = ?", JSON.stringify(notes), guild, id);
}


/** A member's messages flagged by the bot in the last 30 days (an Unsure case and the Remove it that followed are one), and how many staff undid. */
export async function flaggedCount(ctx: Ctx, guild: string, user: string): Promise<{ n: number; undone: number }> {
  const [row] = await ctx.sql.query<{ n: number; undone: number | null }>(
    "select count(distinct message_id) as n, sum(status = 'undone') as undone from moderation_cases where guild_id = ? and user_id = ? and at > ? and by_id = '' and kind in ('remove', 'unsure', 'urgent')",
    guild, user, Date.now() - 30 * 86_400_000);
  return { n: row?.n ?? 0, undone: row?.undone ?? 0 };
}

// ── The server's facts: its name and owner, kept a day ──

export async function serverFacts(ctx: Ctx, server: Server): Promise<{ owner: string; name: string }> {
  const kept = rowOf<{ owner: string; name: string; at: number } | null>(server.rows, "owner", null);
  if (kept && kept.at > Date.now() - 86_400_000) return kept;
  try {
    const info = await ctx.discord.getServer(server.guild);
    const facts = { owner: info.owner, name: info.name, at: Date.now() };
    server.rows.set("owner", facts);
    await saveRow(ctx, server.guild, "owner", facts);
    return facts;
  } catch (error) {
    if (isBusy(error)) throw error;
    return kept ?? { owner: "", name: "the server" };
  }
}

// ── Mod alerts ──

/** The Mod alerts channel: the setting, or a private #mod-alerts made now (once a day at most). Null when there's none. */
export async function alertsChannel(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings): Promise<string | null> {
  if (settings.alertChannel) return settings.alertChannel;
  const made = rowOf<{ channel: string; at: number } | null>(server.rows, "alerts_made", null);
  const today = new Date().toISOString().slice(0, 10);
  if (made && made.at > Date.now() - 86_400_000) return null;
  try {
    // Private to the staff roles of now (the bot can't change who sees it later: that needs Manage Roles, which it doesn't ask for).
    const roles = (await core.staffRoles(server.guild)).slice(0, 20);
    const { id } = await ctx.discord.createChannel({ guild: server.guild, name: "mod-alerts", private: true, roles, topic: INTRO.topic });
    await saveRow(ctx, server.guild, "alerts_made", { channel: id, at: Date.now(), roles });
    server.rows.set("alerts_made", { channel: id, at: Date.now(), roles });
    await core.setSetting(server.guild, "alertChannel", id);
    settings.alertChannel = id;
    await postIntro(ctx, core, server, id);
    return id;
  } catch (error) {
    if (isBusy(error)) throw error;
    core.log(`couldn't make #mod-alerts: ${(error as Error).message}`);
    await core.problem(server.guild, "alerts", INTRO.noChannel(slash(core, "setup")));
    if (rowOf<string>(server.rows, "noplace_dm", "") !== today) {
      await saveRow(ctx, server.guild, "noplace_dm", today);
      server.rows.set("noplace_dm", today);
      const facts = await serverFacts(ctx, server);
      if (facts.owner) await tell(ctx, facts.owner, INTRO.noPlace(facts.name, slash(core, "setup")));
    }
    return null;
  }
}

/** One of moderation's commands as people type it here: "/setup" alone, "/mod setup" with other modules. */
export const slash = (core: ModCore, name: string) => `/${core.command(name, "mod")}`;

/** The intro card, posted first in a new Mod alerts channel: its content mentions the owner once. */
export async function postIntro(ctx: Ctx, core: ModCore, server: Server, channel: string): Promise<void> {
  const { owner } = await serverFacts(ctx, server);
  const { keepText } = await core.settings(server.guild);
  await core.post({ guild: server.guild, channel, purpose: "alerts" }, {
    content: INTRO.hello(owner ? userMention(owner) : "Hello"),
    embeds: [{ title: INTRO.title, description: INTRO.text(slash(core, "setup"), lengthWords(keepText)).join("\n\n"), color: COLORS.brand }],
    components: [pingRow()],
  });
}

export const pingRow = (): Row => ({ type: "row", components: [
  { type: "button", customId: "moderation:pingme", label: PINGS.me, style: "primary" },
  { type: "button", customId: "moderation:pingstop", label: PINGS.stop, style: "secondary" },
] });

/** The line urgent cards start with: the ping list and the role to ping, mentioned. Null when nobody is on it. */
export async function pingLine(ctx: Ctx, server: Server, settings: ModSettings): Promise<string | null> {
  const people = pingList(server, (await serverFacts(ctx, server)).owner).slice(0, PINGS_MAX).map(userMention);
  if (settings.pingRole) people.push(`<@&${settings.pingRole}>`);
  return people.length ? CARD.pingLine(joinList(people)) : null;
}

// ── Cards ──

/**
 * What a card keeps on its case, so it can be drawn again when handled or merged into. `swept`: the ids of the other
 * messages a scam took. `ban`: the case of the ban a strike step made, so Undo can lift it. `undeleted`: a held message
 * the bot couldn't delete at its 10 minutes, and why (no Manage Messages, or else), as the card's Done line says.
 * `raid`: a raider's removal, summed onto the raid's card, so Needs a look leaves it to the raid block.
 */
export interface CardNotes { embed: Embed; kind: CardKind; done?: string[]; link?: string; appealCard?: string; appealChannel?: string | null; swept?: string[]; ban?: number; undeleted?: "permission" | "other"; raid?: boolean }
export type CardKind = "removal" | "unsure" | "safety" | "urgent" | "staff" | "record" | "minorsHeld";

/** A button (a form's when `modal` is given). */
export const button = (customId: string, label: string, style: Button["style"] = "secondary", modal?: string): Button => ({ type: "button", customId, label, style, ...(modal ? { modal } : {}) });

const link = (url: string, label: string): Button => ({ type: "button", url, label, style: "link" });

/** The second row every member card has: Time out, Kick, Ban (each opens its form). */
export const actRow = (user: string, id: number): Row => ({ type: "row", components: [
  button(`moderation:to:${user}:${id}`, "Time out", "secondary", "moderation-timeout"),
  button(`moderation:kick:${user}:${id}`, "Kick", "secondary", "moderation-kick"),
  button(`moderation:ban:${user}:${id}`, "Ban", "danger", "moderation-ban"),
] });
export const historyButton = (user: string) => button(`moderation:hist:${user}`, "History");

/** A card's rows by its kind, live or handled (`handled`: only History, plus Kick and Ban on a right call). */
export function cardRows(kind: CardKind, c: Pick<Case, "case_id" | "user_id">, linkTo: string | undefined, handled?: "right" | "done"): Row[] {
  const { case_id: id, user_id: user } = c;
  if (handled === "right") return [{ type: "row", components: [historyButton(user), ...actRow(user, id).components.slice(1)] }];
  if (handled || kind === "record") return [{ type: "row", components: [historyButton(user)] }];
  const go = linkTo ? [link(linkTo, "Go to it")] : [];
  if (kind === "staff") return [{ type: "row", components: [button(`moderation:sundo:${id}`, "Undo"), historyButton(user)] }];
  if (kind === "unsure") return [{ type: "row", components: [button(`moderation:rm:${id}`, "Remove it", "danger"), button(`moderation:del:${id}`, "Delete only"), button(`moderation:fine:${id}`, "It's fine", "success"), ...go, historyButton(user)] }, actRow(user, id)];
  if (kind === "safety") return [{ type: "row", components: [button(`moderation:onit:${id}`, "I'm on it", "primary"), button(`moderation:joke:${id}`, "It was a joke"), ...go, historyButton(user)] }];
  const first = [button(`moderation:undo:${id}`, "Undo, it was fine", "success"), ...(kind === "minorsHeld" ? [button(`moderation:del:${id}`, "Delete it", "danger")] : [button(`moderation:right:${id}`, "Right call")]), historyButton(user)];
  return [{ type: "row", components: first }, actRow(user, id)];
}

/** Where a message is: a link to it (Unsure cards), or to the one before it in its channel (removed ones). */
export async function messageLink(ctx: Ctx, guild: string, channel: string, message: string, at: number, gone: boolean): Promise<string> {
  if (!gone) return `https://discord.com/channels/${guild}/${channel}/${message}`;
  const [before] = await ctx.sql.query<{ message_id: string }>(
    "select message_id from moderation_messages where guild_id = ? and at >= ? and at < ? and channel_id = ? and removed = 0 order by at desc limit 1", guild, at - 3_600_000, at, channel);
  return `https://discord.com/channels/${guild}/${channel}${before ? `/${before.message_id}` : ""}`;
}

/** A card's description: the text in a code block (in a spoiler for the safety rules), where, and its files' names. */
export function describe(c: Pick<Case, "text" | "rule_id" | "channel_id" | "at" | "files">, linkTo: string): string {
  const files = c.files ? (JSON.parse(c.files) as string[]) : [];
  return [quoted(fitText(c.text, 1000) || " ", SPOILERED.includes(c.rule_id)), CARD.where(channelMention(c.channel_id), c.at, linkTo), files.length ? CARD.files(files) : ""].filter(Boolean).join("\n");
}

export interface Posted { card: string | null; summed: boolean; merged: boolean }

/**
 * Post a case's card in Mod alerts: urgent cards with the ping line; removals merged onto the member's open card from
 * the last 5 minutes; past the hour's cap, into the summary instead. Saves where it went.
 */
export async function postCard(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, c: Case, notes: CardNotes, options: { exempt?: boolean } = {}): Promise<Posted> {
  const guild = server.guild;
  const capKey = notes.kind === "unsure" ? "unsure" : notes.kind === "removal" ? "cards" : null;
  if (notes.kind === "removal") {
    const [open] = await ctx.sql.query<Case>(
      "select * from moderation_cases where guild_id = ? and user_id = ? and at > ? and card_id != '' and card_case = 0 and status = 'open' and kind = 'remove' and case_id != ? order by case_id desc limit 1",
      guild, c.user_id, Date.now() - MERGE_MS, c.case_id);
    if (open) return mergeInto(ctx, guild, open, c, notes);
  }
  if (capKey && !options.exempt && hourCount(server, capKey) >= (capKey === "unsure" ? UNSURE_PER_HOUR : CARDS_PER_HOUR)) {
    await ctx.sql.exec("update moderation_cases set summed = 2, notes = ? where guild_id = ? and case_id = ?", JSON.stringify(notes), guild, c.case_id);
    await armSummary(core, guild);
    return { card: null, summed: true, merged: false };
  }
  const channel = await alertsChannel(ctx, core, server, settings);
  const urgent = notes.kind === "urgent" || notes.kind === "safety" || notes.kind === "minorsHeld";
  const content = urgent ? await pingLine(ctx, server, settings) : null;
  const sent = await core.post({ guild, channel, purpose: "alerts" }, { ...(content ? { content } : {}), embeds: [notes.embed], components: cardRows(notes.kind, c, notes.link) });
  await ctx.sql.exec("update moderation_cases set card_id = ?, card_channel = ?, notes = ? where guild_id = ? and case_id = ?", sent.ok ? sent.id : "", channel ?? "", JSON.stringify(notes), guild, c.case_id);
  if (capKey) await countHour(ctx, server, capKey);
  return { card: sent.ok ? sent.id : null, summed: false, merged: false };
}

/** A removal onto the member's open card: "3 messages removed · No flooding, No repeating", Undo undoing them all. */
async function mergeInto(ctx: Ctx, guild: string, open: Case, c: Case, notes: CardNotes): Promise<Posted> {
  await ctx.sql.exec("update moderation_cases set card_case = ?, card_id = ?, card_channel = ?, notes = ? where guild_id = ? and case_id = ?", open.case_id, open.card_id, open.card_channel, JSON.stringify(notes), guild, c.case_id);
  const all = await cardCases(ctx, guild, open.case_id);
  const rules = [...new Set(all.map(one => ruleNameOf(one)))];
  await redraw(ctx, open, () => ({ ...notes.embed, title: CARD.merged(all.length, rules.join(", ")) }));
  return { card: open.card_id, summed: false, merged: true };
}

/** The rule's name a case was made for, as kept on it. */
export const ruleNameOf = (c: Pick<Case, "notes" | "rule_id">) => {
  try { return (JSON.parse(c.notes) as CardNotes).embed.title?.split(" · ").slice(1).join(" · ") || c.rule_id; } catch { return c.rule_id; }
};

/**
 * A handled card: grey, its title starting "Undone ·" (and the like), a Handled field saying who and when, and only
 * History left (Kick and Ban too on a right call).
 */
export async function markCard(ctx: Ctx, c: Case, prefix: string, handled: string, rows: "right" | "done" = "done"): Promise<void> {
  await redraw(ctx, c, embed => ({
    ...embed, color: COLORS.muted, title: `${prefix} ${(embed.title ?? "").replace(/^(Undone|Right call|Dismissed|Removed|Deleted|On it|Accepted|Kept) · /, "")}`.trim(),
    fields: [...(embed.fields ?? []).filter(field => field.name !== "Handled"), { name: "Handled", value: handled }],
  }), rows);
}

/** Add a line to a card's Done field (a DM that didn't go, a step Discord refused). */
export async function noteOnCard(ctx: Ctx, guild: string, caseId: number, line: string): Promise<void> {
  const c = await getCase(ctx, guild, caseId);
  if (c) await redraw(ctx, c, embed => ({ ...embed, fields: (embed.fields ?? []).map(field => (field.name === "Done" ? { ...field, value: `${field.value} ${line}` } : field)) }));
}

/** The case a card belongs to: itself, or (for one merged onto another's card) the case the card was posted for. */
export const cardOwner = async (ctx: Ctx, c: Case): Promise<Case> => (c.card_case ? (await getCase(ctx, c.guild_id, c.card_case)) ?? c : c);

/**
 * Draw a card again after a change to its embed (kept on the case it was posted for, so it can be drawn again later).
 * A case merged onto a card draws that card, never one of its own; a card whose case was handled keeps its handled
 * buttons (`rows` is for a case whose status was just changed, so not yet read back).
 */
async function redraw(ctx: Ctx, c: Case, change: (embed: Embed) => Embed, rows?: "right" | "done"): Promise<void> {
  const owner = await cardOwner(ctx, c);
  if (!owner.card_id || !owner.notes) return;
  const notes = JSON.parse(owner.notes) as CardNotes;
  notes.embed = change(notes.embed);
  await setCaseNotes(ctx, owner.guild_id, owner.case_id, notes);
  const shown = rows ?? (owner.status === "open" ? undefined : owner.status === "right" ? "right" : "done");
  try { await ctx.discord.edit(owner.card_id, { embeds: [notes.embed], components: cardRows(notes.kind, owner, notes.link, shown) }, owner.card_channel || undefined); }
  catch (error) { console.log(`[moderation] couldn't edit card ${owner.card_id}: ${(error as Error).message}`); }
}

// ── The hourly summary ──

export async function armSummary(core: ModCore, guild: string): Promise<void> {
  const hour = (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000;
  await core.timers.set({ guild, kind: "summary", key: guild, when: new Date(hour), sooner: true });
}

/** The summary's timer: the last hour's small clean-ups and held-back cards, with Put one back… (nothing to say: nothing posted). */
export async function postSummary(ctx: Ctx, core: ModCore, server: Server, settings: ModSettings, until: number): Promise<void> {
  const guild = server.guild, since = rowOf<number>(server.rows, "summary_at", until - 3_600_000);
  const rows = await ctx.sql.query<Case>("select * from moderation_cases where guild_id = ? and summed > 0 and at > ? and at <= ? order by summed desc, case_id desc limit 500", guild, since, until);
  await saveRow(ctx, guild, "summary_at", until);
  if (!rows.length) return;
  const lines: string[] = [];
  const small = rows.filter(row => row.summed === 1);
  const byRule = new Map<string, Case[]>();
  for (const row of small) byRule.set(ruleNameOf(row), [...(byRule.get(ruleNameOf(row)) ?? []), row]);
  for (const [rule, cases] of byRule) lines.push(`${plural(cases.length, "message")} removed by ${rule}, from ${plural(new Set(cases.map(one => one.user_id)).size, "member")}.`);
  const held = rows.filter(row => row.summed === 2);
  const unsure = held.filter(row => row.kind === "unsure").length;
  if (held.length) lines.push(CARD.summaryHeld(held.length - unsure, unsure));
  const zone = await core.timezone(guild);
  const removals = rows.filter(row => row.kind === "remove" && row.status === "open").slice(0, 25);
  const select: Row | null = removals.length ? { type: "row", components: [{
    type: "select", customId: "moderation:back", placeholder: CARD.putOneBack,
    options: removals.map(row => {
      const at = zonedParts(row.at, zone);
      return { value: String(row.case_id), label: fitText(`${row.user_name} · '${row.text || "…"}' · ${String(at.hour).padStart(2, "0")}:${String(at.minute).padStart(2, "0")}`, 100), description: fitText(ruleNameOf(row), 100) };
    }),
  }] } : null;
  const channel = await alertsChannel(ctx, core, server, settings);
  await core.post({ guild, channel, purpose: "alerts" }, { embeds: [{ title: CARD.summaryTitle, description: lines.join("\n"), color: COLORS.muted }], ...(select ? { components: [select] } : {}) });
}

/** A rule's response in words ("Delete it and give a strike"). */
export const responseWords = (response: string) => RESPONSES[response] ?? response;
