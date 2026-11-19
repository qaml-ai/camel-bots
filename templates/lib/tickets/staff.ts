// Staff's side: who counts as staff (isTicketStaff), who is pinged for a ticket, telling staff about one, and what
// staff do on it: Join, Claim, Take it over, Unclaim, Note, Move, Priority, add and remove members, and Ping me. Each
// action is a plain function the cards and the page share, and checks who may act itself (staffTicket), fresh.
import type { ChannelPermissions, CommandEvent, Ctx, InteractionEvent, Message } from "camel-bots";
import { card, channelMention, errorText, escapeMarkdown, fitText, hasAnyRole, isBusy, joinList, roleMention, userMention } from "../core/index.ts";
import { CLAIM_LOCKS, MEMBERS_MAY_ADD, NAME_FORMAT, OWNER_FALLBACK, PING_MAX, PING_USERS, PRIORITIES, ROLE_PINGS, TEXT, TICKET_TYPES } from "./config.ts";
import { teamOf, type TicketSettings, type TicketsCore } from "./settings.ts";
import { getState, getTicket, pingList, pingRows, save, setPings, ticketIn, type Ticket } from "./store.ts";
import { button, fill, isIn, joinClaimRow, mentions, named, noPings, orBusy, orNull, pingMeButton, quietly, refreshCards, row, sendIn, tell, typeName, typeOf } from "./cards.ts";
import { setCheck } from "./timers.ts";

const ALL_TYPES = TICKET_TYPES.map(type => type.id);
type Action = (event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket) => Promise<void>;

/** The roles that handle a type: its own team when set, else Ticket staff. */
export function handlersOf(s: TicketSettings, type: string): string[] {
  const team = teamOf(s, type);
  return team.length ? team : s.staffRoles;
}

/**
 * The types (of `among`) someone handles: all of them for the owner and General's staff roles; those whose handlers'
 * roles they have; and, while Ticket staff is empty, all of them for whoever posted the panel while they still hold Manage Server. One fetchMember.
 */
export async function typesHandled(ctx: Ctx, core: TicketsCore, guild: string, user: string, among: readonly string[] = ALL_TYPES): Promise<string[]> {
  const member = await core.member(guild, user);
  if (!member) return [];
  if (await core.isStaff(guild, user, member.roles)) return [...among];
  const s = await core.settings(guild);
  const mine = among.filter(type => hasAnyRole(member.roles, handlersOf(s, type)));
  if (mine.length || s.staffRoles.length) return mine;
  if ((await getState(ctx, guild)).setup_by !== user) return [];
  // The poster's power lasts only while Discord says they still have Manage Server. A failed read is no; a busy one throws.
  const held = await ctx.discord.memberPermissions(guild, user).catch(error => { if (isBusy(error)) throw error; return null; });
  return held?.includes("manageServer") ? [...among] : [];
}

/** Whether someone may act as staff on a ticket of `type` (of any type when left out). */
export async function isTicketStaff(ctx: Ctx, core: TicketsCore, guild: string, user: string, type?: string): Promise<boolean> {
  return (await typesHandled(ctx, core, guild, user, type ? [type] : ALL_TYPES)).length > 0;
}

/** Who is acting: their Discord id and name (a note keeps the name). */
export type Actor = { id: string; name: string };
/** Why not: missing ticket, staff rights, timeout, state, another claim, member, Discord, or nothing to do. */
export type Why = "gone" | "staff" | "timedOut" | "state" | "handled" | "member" | "discord" | "nothing";
export type Refused = { ok: false; why: Why; said: string; text: string; holder?: string };
/** Done: `said` names the page's answer; `text` is the card's words (empty when it says nothing). */
export type Result<T = unknown> = ({ ok: true; said: string; text: string } & T) | Refused;
export const refuse = (why: Why, said: string, text: string): Refused => ({ ok: false, why, said, text });
const done = (said: string, text = ""): Result => ({ ok: true, said, text });

/** Whether Discord has someone timed out now (their member, read once per event). */
const timedOut = async (core: TicketsCore, guild: string, user: string) => ((await core.member(guild, user))?.timedOutUntil ?? 0) > Date.now();

/** Staff for the type right now: "no" when they aren't, "timedOut" when they are but Discord has them timed out. */
export async function staffNow(ctx: Ctx, core: TicketsCore, guild: string, user: string, type: string): Promise<"yes" | "no" | "timedOut"> {
  if (!(await typesHandled(ctx, core, guild, user, [type])).length) return "no";
  return (await timedOut(core, guild, user)) ? "timedOut" : "yes";
}

export type TicketWho = "staff" | "opener" | "openerOrStaff" | "inIt";
/** The same permission and state rules for a card and a plain function. Openers and members pass as themselves. */
export async function ticketAccess(ctx: Ctx, core: TicketsCore, t: Ticket, user: string, state: "open" | "closed" | null, refusal: string, who: TicketWho = "staff"): Promise<Refused | null> {
  const theirs = user === t.opener_id || (who === "inIt" && t.members.includes(user));
  if (who === "opener") {
    if (!theirs) return refuse("staff", "staff", refusal);
  } else if (!(theirs && who !== "staff")) {
    const may = await staffNow(ctx, core, t.guild_id, user, t.type);
    if (may === "no") return refuse("staff", "staff", refusal);
    if (may === "timedOut") return refuse("timedOut", "timedOut", TEXT.timedOutStaff);
  }
  if (state === "open" && t.status !== "open") return refuse("state", "closed", TEXT.ticketClosed);
  if (state === "closed" && t.status !== "closed") return refuse("state", "open", "");
  return null;
}

export async function staffTicket(ctx: Ctx, core: TicketsCore, guild: string, user: string, number: number, state: "open" | "closed" | null, refusal: keyof typeof TEXT, who: TicketWho = "staff"): Promise<{ ok: true; t: Ticket } | Refused> {
  const t = await getTicket(ctx, guild, number);
  if (!t) return refuse("gone", "gone", TEXT.ticketGone);
  return await ticketAccess(ctx, core, t, user, state, TEXT[refusal], who) ?? { ok: true, t };
}

/** Those of `ids` still staff for the type (`limit` at most: a thread is made with 10). Someone who isn't leaves its ping list. */
export async function stillStaff(ctx: Ctx, core: TicketsCore, guild: string, ids: readonly string[], type: string, limit = 9): Promise<string[]> {
  const kept: string[] = [];
  for (const id of ids.slice(0, limit)) {
    if (await isTicketStaff(ctx, core, guild, id, type)) kept.push(id);
    else await setPings(ctx, guild, id, [type], null);
  }
  return kept;
}

/**
 * Who is pinged for a new ticket of a type: the staff on its ping list, else the server's owner, so a ticket always
 * reaches someone. Only people who are staff for the type right now (the list can be out of date).
 */
export async function pingedFor(ctx: Ctx, core: TicketsCore, guild: string, type: string, staffChannel: boolean): Promise<{ ids: string[]; owner: boolean }> {
  const ids = await stillStaff(ctx, core, guild, await pingListed(ctx, guild, type), type, PING_MAX);
  if (ids.length || (OWNER_FALLBACK === "no-staff-channel" && staffChannel)) return { ids, owner: false };
  return { ids: [(await ctx.discord.getServer(guild)).owner], owner: true };
}

/** Whom pingedFor looks at for a type: PING_USERS, then its ping list, PING_MAX at most. */
const pingListed = async (ctx: Ctx, guild: string, type: string) => [...new Set([...PING_USERS, ...(await pingList(ctx, guild, type))])].slice(0, PING_MAX);

/**
 * pingedFor for every type, read only, for the page's Pinged column: who a new ticket of each type pings now (staff for
 * it right now, never someone on a list who isn't), and `owner` when it's the server's owner instead. The lists aren't
 * trimmed here. One typesHandled per person checked (its member read is once per event), and only the first `most` on
 * each type's list are checked: `more` counts the rest, and `owner` is said only when the whole list was checked. A
 * live page reads this again on every refresh once its fold has been opened, so the cost stays a few reads a type.
 */
export async function pingedNow(ctx: Ctx, core: TicketsCore, guild: string, staffChannel: boolean, most = 3): Promise<Record<string, { ids: string[]; owner: boolean; more: number }>> {
  const handled = new Map<string, string[]>();
  const handles = async (id: string, type: string) => {
    let types = handled.get(id);
    if (!types) {
      types = await typesHandled(ctx, core, guild, id);
      // With a team role for only some types, each other type as isTicketStaff answers it: only the panel poster's power differs.
      if (types.length && types.length < ALL_TYPES.length) {
        for (const other of ALL_TYPES) if (!types.includes(other) && (await isTicketStaff(ctx, core, guild, id, other))) types = [...types, other];
      }
      handled.set(id, types);
    }
    return types.includes(type);
  };
  const pinged: Record<string, { ids: string[]; owner: boolean; more: number }> = {};
  for (const type of ALL_TYPES) {
    const listed = await pingListed(ctx, guild, type), ids: string[] = [], more = Math.max(0, listed.length - most);
    for (const id of listed.slice(0, most)) if (await handles(id, type)) ids.push(id);
    pinged[type] = { ids, more, owner: !ids.length && !more && !(OWNER_FALLBACK === "no-staff-channel" && staffChannel) };
  }
  return pinged;
}

/** The Ping a role setting's mention, or "" (ROLE_PINGS off, none set, or a role the server doesn't let anyone mention). */
export async function rolePing(ctx: Ctx, guild: string, s: TicketSettings): Promise<string> {
  if (!ROLE_PINGS || !s.pingRole) return "";
  const role = (await ctx.discord.listRoles(guild).catch(orNull))?.find(found => found.id === s.pingRole);
  return role?.mentionable === false ? "" : roleMention(s.pingRole);
}

/** Who a ping reaches and where: its mentions (or "Staff" when none may be named), whether they are the claimer, and whether it goes in the ticket. */
export interface Reach { people: string; claimer: boolean; inTicket: boolean }

/**
 * The one place a ticket's staff are mentioned. A mention in a private thread adds the person to it, so it names only:
 * - staff for the ticket's type right now (the claimer first with `claimer`, else its pinged; the owner when none is
 *   left), and the staff who are left stay in `t.pinged`;
 * - and, in the ticket itself, only those already in it.
 * `role`: also the Ping a role mention (only the ping for a new ticket asks for it), but never inside a thread: it would
 * add everyone in the role to it.
 */
async function reach(ctx: Ctx, core: TicketsCore, t: Ticket, inTicket: boolean, claimer: boolean, role: string): Promise<Reach> {
  const pinged = await stillStaff(ctx, core, t.guild_id, t.pinged, t.type, PING_MAX);
  if (pinged.length < t.pinged.length) await save(ctx, t, { pinged });
  const holder = claimer && t.claimed_by && (await isTicketStaff(ctx, core, t.guild_id, t.claimed_by, t.type)) ? t.claimed_by : "";
  const owner = pinged.length ? [] : [(await ctx.discord.getServer(t.guild_id)).owner];
  const who = holder ? [holder] : [...pinged, ...owner];
  return { people: mentions(inTicket ? who.filter(id => isIn(t, id)) : who, inTicket && t.kind === "thread" ? "" : role) || TEXT.staffWord, claimer: !!holder, inTicket };
}

/**
 * Tell staff about a ticket: under its staff card in the staff channel, else (none, or it refuses) in the ticket. `say`
 * makes the message for the people it may name. A busy Discord throws, so the timer, job or event runs again later and
 * nothing is moved into the ticket by mistake.
 */
export async function notify(ctx: Ctx, core: TicketsCore, t: Ticket, say: (here: Reach) => Message, how: { purpose?: string; claimer?: boolean; role?: string } = {}): Promise<void> {
  const role = how.role ?? "", claimer = !!how.claimer;
  if (t.staff_channel_id) {
    const posted = await core.post({ guild: t.guild_id, channel: t.staff_channel_id, purpose: how.purpose ?? "staff" }, say(await reach(ctx, core, t, false, claimer, role)));
    if (posted.ok) return;
    if (posted.problem === "busy") throw new Error(posted.text);
  }
  await sendIn(ctx, core, t, say(await reach(ctx, core, t, true, claimer, role)));
}

/**
 * What staff are told, or done, again later from a timer (its data): the bus's ping and close, a move, a reopen, and the
 * lock on a closed ticket; and what a claim ("helping", `user`) or a move ("movedLine", `type`) says in the ticket.
 */
export interface Again { do: "ping" | "moved" | "reopened" | "lock" | "close" | "helping" | "movedLine"; user?: string; type?: string; old?: string; text?: string; reason?: string; outcome?: string }

/** The words to staff for an `Again`, for the people they may name. */
export function saying(t: Ticket, again: Again): (here: Reach) => Message {
  return here => again.do === "moved" ? fill(TEXT.movedPing, { old: again.old ?? "", number: t.number, type: typeName(t), people: here.people })
    : again.do === "ping" ? `🔔 ${here.people}, ${noPings(again.text ?? "")}`
      : fill(TEXT.reopenedPing, { people: here.people, type: typeName(t), number: t.number, user: here.inTicket ? named(t, again.user ?? "") : userMention(again.user ?? "") });
}

/** A short tag of a text: pings asked in the same busy minute keep a timer each (the same ping asked twice is one). */
const tag = (text: string) => [...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 7).toString(36);

/**
 * `notify` for after Discord was changed and can't be undone (a move, a reopen) or when a throw would lose it (the bus's
 * ping): a busy Discord must not throw then, as core would undo the ticket's writes and the change would stay. A timer (`again`)
 * says it a minute later instead.
 */
export async function notifyAfter(ctx: Ctx, core: TicketsCore, t: Ticket, again: Again): Promise<void> {
  try {
    await notify(ctx, core, t, saying(t, again), { claimer: again.do !== "moved" });
  } catch (error) {
    if (!isBusy(error)) throw error;
    await core.timers.set({ guild: t.guild_id, kind: "again", key: `${t.number}:${again.do}${again.do === "ping" ? `:${tag(again.text ?? "")}` : ""}`, when: 60_000, data: again });
  }
}

/** What a claim or a move says in the ticket, or null once it isn't true any more (closed, someone else has it, moved again). */
export function ticketLine(t: Ticket, again: Again): string | null {
  if (t.status !== "open") return null;
  if (again.do === "helping") return again.user && t.claimed_by === again.user ? fill(TEXT.helpingNow, { opener: userMention(t.opener_id), staff: named(t, again.user) }) : null;
  return again.do === "movedLine" && t.type === again.type ? fill(TEXT.moved, { type: typeName(t) }) : null;
}

/**
 * Say a claim's or a move's line in the ticket after Discord was changed in a way core can't undo. A busy Discord then
 * must not throw: core would undo the ticket's writes, the change would stay, and a press again would do it twice. A
 * timer (`again`) says it a minute later instead.
 */
async function sayAfter(ctx: Ctx, core: TicketsCore, t: Ticket, again: Again): Promise<void> {
  const line = ticketLine(t, again);
  if (!line) return;
  try {
    await sendIn(ctx, core, t, line);
  } catch (error) {
    if (!isBusy(error)) throw error;
    await core.timers.set({ guild: t.guild_id, kind: "again", key: `${t.number}:${again.do}`, when: 60_000, data: again });
  }
}

/**
 * Give roles access to a channel, or take it away (null), each safe to repeat. The roles it worked for. Discord's refusal
 * is put on the Tickets page for staff to fix, and those roles are left out; a busy Discord throws, so the click runs again.
 * Each place has its own problem (`purpose`): one working must not clear what the other still shows.
 */
export async function setAccess(ctx: Ctx, core: TicketsCore, guild: string, channel: string, changes: ReadonlyArray<readonly [string, ChannelPermissions | null]>, purpose: "access" | "move"): Promise<string[]> {
  const done: string[] = [], refused: string[] = [];
  for (const [role, access] of changes) {
    try {
      await ctx.discord.setPermissions(channel, { role }, access);
      done.push(role);
    } catch (error) {
      if (isBusy(error)) throw error;
      // Taking out an overwrite Discord says isn't there (or a deleted role's): it's out already, as applications counts it.
      if (!access && /Unknown Overwrite|\b10009\b|Unknown Role|\b10011\b|role isn't in this server/i.test(errorText(error))) done.push(role);
      else refused.push(`${roleMention(role)}: ${errorText(error)}`);
    }
  }
  await core.problem(guild, purpose, refused.length ? fill(TEXT.accessProblem, { channel: channelMention(channel), why: refused.join(" ") }) : null);
  return done;
}

/** Ping a ticket's people: the AI handed off (`role`: the Ping a role mention, when this is the new ticket's ping), or the member asked for a person. */
export async function pingStaff(ctx: Ctx, core: TicketsCore, t: Ticket, inTicket: string = TEXT.needsPerson, role = ""): Promise<void> {
  const values = (people: string) => ({ people, type: typeName(t), number: t.number });
  await notify(ctx, core, t, here => (here.inTicket ? fill(inTicket, values(here.people)) : { content: fill(TEXT.needsPerson, values(here.people)), components: [joinClaimRow(t.number)] }), { role });
}

/** Into a ticket's thread (unarchived first: Discord adds nobody to an archived one) or channel. */
export async function addToTicket(ctx: Ctx, t: Ticket, user: string, fresh = false): Promise<void> {
  if (t.kind === "thread" && !fresh) await ctx.discord.editThread(t.channel_id, { archived: false });
  await ctx.discord.addMember(t.channel_id, user);
}

/** A private answer; with Ping me offered on someone's first Join or Claim (once per person). */
async function answerWithOffer(ctx: Ctx, guild: string, user: string, type: string, text: string): Promise<void> {
  if ((await pingRows(ctx, guild, user)).length) return text ? tell(ctx, text) : undefined;
  await setPings(ctx, guild, user, [type], false, true);
  await orBusy(ctx.reply(card({ text: [text, TEXT.offerPing], rows: [row(pingMeButton("secondary"))], ephemeral: true })));
}

/** Let a staff member into a ticket's thread or channel, kept in `joined` so Join knows. Discord's refusal, or "". */
async function letIn(ctx: Ctx, t: Ticket, user: string): Promise<string> {
  if (t.joined.includes(user)) return "";
  try {
    await addToTicket(ctx, t, user);
  } catch (error) {
    if (isBusy(error)) throw error;
    return errorText(error);
  }
  await save(ctx, t, { joined: [...t.joined, user] });
  return "";
}

export async function joinTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaffJoin");
  if (!checked.ok) return checked;
  const t = checked.t;
  const user = actor.id, where = { channel: channelMention(t.channel_id) };
  const roles = (await core.member(t.guild_id, user))?.roles ?? [];
  let said = "alreadyIn", text = fill(TEXT.alreadyIn, where);
  if (t.kind === "channel" && hasAnyRole(roles, handlersOf(await core.settings(t.guild_id), t.type))) { said = "canSee"; text = fill(TEXT.canSee, where); }
  else if (!t.joined.includes(user)) {
    const refused = await letIn(ctx, t, user);
    if (refused) return refuse("discord", "cantAdd", fill(TEXT.cantAddOther, { why: refused }));
    said = "joined"; text = fill(TEXT.joined, where);
  }
  return done(said, text);
}

/** CLAIM_LOCKS: a claimed channel ticket is read-only for the other handlers; `claimer` null opens it to them again. */
async function lockClaim(ctx: Ctx, core: TicketsCore, t: Ticket, claimer: string | null): Promise<void> {
  if (!CLAIM_LOCKS || t.kind !== "channel") return;
  const perms: ChannelPermissions = claimer ? { allow: ["view", "history"], deny: ["send"] } : { allow: ["view", "send", "history"] };
  for (const role of handlersOf(await core.settings(t.guild_id), t.type)) await ctx.discord.setPermissions(t.channel_id, { role }, perms).catch(() => undefined);
  if (claimer) await ctx.discord.setPermissions(t.channel_id, { user: claimer }, { allow: ["view", "send", "history"] }).catch(() => undefined);
}

/**
 * Someone has the ticket now: in its thread, both cards say so, and the member is told. A busy Discord while they're
 * let into the thread throws before anything else changed, so the claim is undone and pressed again. Once the cards say
 * it, the claim stands: with Discord busy the member is told a minute later (sayAfter), so nothing is said twice. A
 * channel is locked last (that never throws).
 */
async function haveIt(ctx: Ctx, core: TicketsCore, t: Ticket, user: string): Promise<void> {
  if (t.kind === "thread") await letIn(ctx, t, user);
  await refreshCards(ctx, core, t);
  await sayAfter(ctx, core, t, { do: "helping", user });
  await lockClaim(ctx, core, t, user);
}

/** Claim, from either card: a conditional write, so two claims can't both win; the loser may take it over. */
export async function claimTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaffClaim");
  if (!checked.ok) return checked;
  const t = checked.t;
  const user = actor.id;
  if (t.claimed_by === user) return done("yours", TEXT.yours);
  if (t.claimed_by || !(await save(ctx, t, { claimed_by: user }, "unclaimed"))) {
    const holder = t.claimed_by || (await ticketIn(ctx, t.guild_id, t.channel_id))?.claimed_by || user;
    return { ...refuse("handled", "hasIt", fill(TEXT.hasIt, { staff: userMention(holder) })), holder };
  }
  await haveIt(ctx, core, t, user);
  return done("claimed");
}

/** Take it over: the presser becomes the claimer, and the one before is told under the staff card. */
export async function takeTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaffClaim");
  if (!checked.ok) return checked;
  const t = checked.t;
  const user = actor.id, before = t.claimed_by;
  await save(ctx, t, { claimed_by: user });
  await haveIt(ctx, core, t, user);
  if (before && before !== user && t.staff_channel_id) {
    const said = fill(TEXT.tookOver, { old: userMention(before), staff: userMention(user), type: typeName(t), number: t.number });
    await core.post({ guild: t.guild_id, channel: t.staff_channel_id, purpose: "staff" }, said);
  }
  return done("yours", TEXT.yours);
}

export async function unclaimTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff");
  if (!checked.ok) return checked;
  const t = checked.t;
  await save(ctx, t, { claimed_by: "" });
  await lockClaim(ctx, core, t, null);
  await refreshCards(ctx, core, t);
  return done("unclaimed", TEXT.unclaimed);
}

/** A staff note (the Note form): on the staff card and in the transcript, never shown to the member. */
export async function noteTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, text: string): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff");
  if (!checked.ok) return checked;
  const t = checked.t;
  text = fitText(text.trim(), 1000);
  if (!text) return refuse("nothing", "writeNote", "");
  await save(ctx, t, { notes: [...t.notes, { by: actor.id, name: actor.name, at: Date.now(), text }] });
  await refreshCards(ctx, core, t);
  return done("noteSaved", TEXT.noteSaved);
}

/** Priority, from the staff card's select: staff's choice sticks (a later triage leaves it), and reminders follow it. */
export async function prioritizeTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, priority: number): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff");
  if (!checked.ok) return checked;
  const t = checked.t;
  if (!Number.isInteger(priority) || !PRIORITIES[priority]) return refuse("nothing", "pickPriority", "");
  await save(ctx, t, { priority, priority_by: "staff" });
  await refreshCards(ctx, core, t);
  await setCheck(ctx, core, t);
  return done("priority");
}

/** Move's private card: a select of the other types, each with who handles it. */
async function moveCard(ctx: Ctx, s: TicketSettings, t: Ticket): Promise<void> {
  const roles = await ctx.discord.listRoles(t.guild_id).catch(() => []);
  const team = (type: string) => joinList(handlersOf(s, type).map(id => roles.find(role => role.id === id)?.name ?? "").filter(Boolean)) || TEXT.ticketStaff;
  const options = TICKET_TYPES.filter(type => type.id !== t.type).slice(0, 25)
    .map(type => ({ label: fitText(`${type.emoji} ${type.name}`, 100), value: type.id, description: fitText(team(type.id), 100) }));
  const select = row({ type: "select", customId: `tickets:move:${t.number}`, placeholder: TEXT.movePick, options });
  await ctx.reply(card({ title: fill(TEXT.moveTitle, { number: t.number }), rows: [select], ephemeral: true }));
}

/** Move to another type: renamed (once in 10 minutes), its permissions and claim to the new team, the new pinged told. */
export async function moveTicket(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, destination: string): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff");
  if (!checked.ok) return checked;
  const t = checked.t;
  const s = await core.settings(t.guild_id);
  const to = typeOf(destination);
  if (!to || to.id === t.type) return refuse("nothing", "pickType", "");
  const old = typeName(t), oldHandlers = handlersOf(s, t.type), newHandlers = handlersOf(s, to.id), now = Date.now();
  // Discord allows two renames in 10 minutes, and the bot renames only here.
  const rename = now - t.renamed_at > 10 * 60_000;
  const claimed = t.claimed_by && (await isTicketStaff(ctx, core, t.guild_id, t.claimed_by, to.id)) ? t.claimed_by : "";
  const { ids } = await pingedFor(ctx, core, t.guild_id, to.id, !!t.staff_channel_id);
  const renamedBefore = t.renamed_at;
  await save(ctx, t, { type: to.id, type_name: to.name, pinged: ids, claimed_by: claimed, renamed_at: rename ? now : t.renamed_at });
  // First what is safe to repeat, so a busy Discord throws and the move is pressed again: with no staff channel the new
  // team is let into a thread (as a new ticket does, or the ping below names only "Staff"), a channel's access. The new
  // team is let in before the old one is taken out, so a busy Discord between them leaves both able to see it.
  if (t.kind === "thread" && !t.staff_channel_id) for (const id of ids.slice(0, 9).filter(found => !isIn(t, found))) await letIn(ctx, t, id);
  if (t.kind === "channel") {
    const allow: ChannelPermissions = { allow: ["view", "send", "history"] };
    const changes: Array<[string, ChannelPermissions | null]> = [...newHandlers.map(role => [role, allow] as [string, ChannelPermissions]), ...oldHandlers.filter(role => !newHandlers.includes(role)).map(role => [role, null] as [string, null])];
    await setAccess(ctx, core, t.guild_id, t.channel_id, changes, "move");
  }
  // Then the rename, which can't be taken back (Discord counts it). From here the move stands and nothing throws busy, so
  // a press again never renames it or says it twice. Discord limits renames (two in 10 minutes, by anyone): if it won't,
  // in any way, the old name stays and the move goes on.
  const name = fill(NAME_FORMAT, { type: to.id, number: t.number, user: t.opener_name }).slice(0, 100);
  const renamed = rename && await (t.kind === "thread" ? ctx.discord.editThread(t.channel_id, { name }) : ctx.discord.editChannel(t.channel_id, { name })).then(() => true, () => false);
  if (rename && !renamed) await save(ctx, t, { renamed_at: renamedBefore });
  await sayAfter(ctx, core, t, { do: "movedLine", type: to.id });
  await refreshCards(ctx, core, t);
  await notifyAfter(ctx, core, t, { do: "moved", old });
  return done(renamed ? "moved" : "movedKeepsName", renamed ? fill(TEXT.movedAnswer, { type: to.name }) : TEXT.movedKeepsName);
}

/** Add or remove a person. The command supplies its answer so the shared function needs no event. */
export async function changeMember(ctx: Ctx, core: TicketsCore, guild: string, actor: Actor, number: number, member: string, adding: boolean,
  how: { bot?: boolean; name?: string; reply: boolean; openerMay?: boolean; answer?: (line: string) => Promise<void> }): Promise<Result> {
  const checked = await staffTicket(ctx, core, guild, actor.id, number, "open", "onlyStaff", how.openerMay ? "openerOrStaff" : "staff");
  if (!checked.ok) return checked;
  const t = checked.t, user = member;
  if (how.bot) return refuse("member", "bot", TEXT.botMember);
  if (!adding && user === t.opener_id) return refuse("member", "isOpener", TEXT.isOpener);
  try {
    await (adding ? addToTicket(ctx, t, user) : ctx.discord.removeMember(t.channel_id, user));
  } catch (error) {
    if (isBusy(error)) throw error;
    const thread = adding && t.kind === "thread";
    return refuse("discord", thread ? "cantAdd" : "cantChange", thread ? fill(TEXT.cantAdd, { user: userMention(user), channel: channelMention(t.parent_id) }) : fill(TEXT.cantAddOther, { why: errorText(error) }));
  }
  const members = adding ? [...new Set([...t.members, user])] : t.members.filter(id => id !== user);
  await save(ctx, t, { members, joined: t.joined.filter(id => id !== user) });
  // Someone taken out is named in words: a mention would add them to the thread again.
  const who = adding ? userMention(user) : escapeMarkdown(how.name ?? TEXT.someone);
  const line = fill(adding ? TEXT.added : TEXT.removed, { user: who, by: userMention(actor.id) });
  if (how.reply && how.answer) await how.answer(line);
  else await quietly(sendIn(ctx, core, t, line));
  return done(adding ? "added" : "removed");
}

/** `/ticket add-member` and `remove-member`, in a ticket: staff (and the opener with MEMBERS_MAY_ADD). */
export async function memberCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  const user = String(event.options.member ?? ""), adding = event.name === "add-member";
  const t = event.guild ? await ticketIn(ctx, event.guild, event.channel, true) : null;
  if (!t) return tell(ctx, TEXT.outside);
  const result = await changeMember(ctx, core, event.guild!, event.user, t.number, user, adding, {
    bot: event.resolved?.users?.[user]?.bot, name: event.resolved?.users?.[user]?.name, reply: true, openerMay: MEMBERS_MAY_ADD,
    answer: line => orBusy(ctx.reply(line)).then(() => undefined),
  });
  if (result.text) await tell(ctx, result.text);
}

/** A wanted ping state, never a toggle. `types` is what the answer names (the owner fallback may name fewer). */
export async function setMyPings(ctx: Ctx, core: TicketsCore, guild: string, user: string, on: boolean): Promise<Result<{ types: string[] }>> {
  const types = await typesHandled(ctx, core, guild, user);
  if (!types.length) return refuse("staff", "noTypes", TEXT.noTypes);
  if (await timedOut(core, guild, user)) return refuse("timedOut", "timedOut", TEXT.timedOutStaff);
  await setPings(ctx, guild, user, types, on);
  const names = (ids: readonly string[]) => joinList(ids.map(id => typeOf(id)?.name ?? id));
  if (on) return { ok: true, said: "pingOn", text: fill(TEXT.pingOn, { types: names(types) }), types };
  // The types whose new tickets now ping the server's owner: nobody left whom the ping would reach (pingedFor's people:
  // on PING_USERS or the type's list, and staff for it now), as the ping and the page's Who's pinged count them. Read only.
  const staffChannel = !!(await core.settings(guild)).logChannel, alone: string[] = [];
  for (const type of types) {
    if (OWNER_FALLBACK === "no-staff-channel" && staffChannel) continue;
    let reached = false;
    for (const id of await pingListed(ctx, guild, type)) if ((reached = await isTicketStaff(ctx, core, guild, id, type))) break;
    if (!reached) alone.push(type);
  }
  return alone.length ? { ok: true, said: "pingOffOwner", text: fill(TEXT.pingOffOwner, { types: names(alone) }), types: alone }
    : { ok: true, said: "pingOff", text: TEXT.pingOff, types };
}

/** Ping me on a card keeps its toggle. */
export async function pingMe(event: InteractionEvent, ctx: Ctx, core: TicketsCore): Promise<string> {
  const guild = event.guild!, user = event.user.id;
  const types = await typesHandled(ctx, core, guild, user);
  if (!types.length) return TEXT.noTypes;
  const on = (await pingRows(ctx, guild, user)).some(found => found.on === 1 && types.includes(found.type));
  return (await setMyPings(ctx, core, guild, user, !on)).text;
}

export const join: Action = async (event, ctx, core, t) => {
  const result = await joinTicket(ctx, core, event.guild!, event.user, t.number);
  if (result.ok || result.why === "discord") await answerWithOffer(ctx, t.guild_id, event.user.id, t.type, result.text);
  else if (result.text) await tell(ctx, result.text);
};
export const claim: Action = async (event, ctx, core, t) => {
  const result = await claimTicket(ctx, core, event.guild!, event.user, t.number);
  if (!result.ok && result.why === "handled") {
    const take = row(button(`tickets:take:${t.number}`, TEXT.takeOver));
    await ctx.reply(card({ text: result.text, rows: [take], ephemeral: true }));
  } else if (result.ok && result.said === "claimed") await answerWithOffer(ctx, t.guild_id, event.user.id, t.type, result.text);
  else if (result.text) await tell(ctx, result.text);
};
export const take: Action = async (event, ctx, core, t) => {
  const result = await takeTicket(ctx, core, event.guild!, event.user, t.number);
  if (result.text) await tell(ctx, result.text);
};
export const unclaim: Action = async (event, ctx, core, t) => {
  const result = await unclaimTicket(ctx, core, event.guild!, event.user, t.number);
  if (result.text) await tell(ctx, result.text);
};
export const note: Action = async (event, ctx, core, t) => {
  const result = await noteTicket(ctx, core, event.guild!, event.user, t.number, event.fields?.note ?? "");
  if (result.text) await tell(ctx, result.text);
};
export const prioritize: Action = async (event, ctx, core, t) => {
  const result = await prioritizeTicket(ctx, core, event.guild!, event.user, t.number, Number(event.values?.[0]));
  if (result.text) await tell(ctx, result.text);
};
export const move: Action = async (event, ctx, core, t) => {
  if (!typeOf(event.values?.[0] ?? "")) {
    const checked = await staffTicket(ctx, core, event.guild!, event.user.id, t.number, "open", "onlyStaff");
    if (!checked.ok) return checked.text ? tell(ctx, checked.text) : undefined;
    return moveCard(ctx, await core.settings(t.guild_id), checked.t);
  }
  const result = await moveTicket(ctx, core, event.guild!, event.user, t.number, event.values![0]!);
  if (result.text) await tell(ctx, result.text);
};
