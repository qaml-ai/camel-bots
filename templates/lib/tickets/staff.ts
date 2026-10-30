// Staff's side: who counts as staff (isTicketStaff), who is pinged for a ticket, telling staff about one, and what
// staff do on it: Join, Claim, Take it over, Unclaim, Note, Move, Priority, add and remove members, and Ping me. Who may
// press each button is checked once, in index.ts (ACTIONS), before these run.
import type { ChannelPermissions, CommandEvent, Ctx, InteractionEvent, Message } from "camel-bots";
import { card, channelMention, errorText, escapeMarkdown, fitText, hasAnyRole, isBusy, joinList, roleMention, userMention } from "../core/index.ts";
import { CLAIM_LOCKS, MEMBERS_MAY_ADD, NAME_FORMAT, OWNER_FALLBACK, PING_MAX, PING_USERS, PRIORITIES, ROLE_PINGS, TEXT, TICKET_TYPES } from "./config.ts";
import { teamOf, type TicketSettings, type TicketsCore } from "./settings.ts";
import { getState, pingList, pingRows, save, setPings, ticketIn, type Ticket } from "./store.ts";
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
 * roles they have; and, while Ticket staff is empty, all of them for whoever posted the panel. One fetchMember.
 */
export async function typesHandled(ctx: Ctx, core: TicketsCore, guild: string, user: string, among: readonly string[] = ALL_TYPES): Promise<string[]> {
  const member = await core.member(guild, user);
  if (!member) return [];
  if (await core.isStaff(guild, user, member.roles)) return [...among];
  const s = await core.settings(guild);
  const mine = among.filter(type => hasAnyRole(member.roles, handlersOf(s, type)));
  if (mine.length || s.staffRoles.length) return mine;
  return (await getState(ctx, guild)).setup_by === user ? [...among] : [];
}

/** Whether someone may act as staff on a ticket of `type` (of any type when left out). */
export async function isTicketStaff(ctx: Ctx, core: TicketsCore, guild: string, user: string, type?: string): Promise<boolean> {
  return (await typesHandled(ctx, core, guild, user, type ? [type] : ALL_TYPES)).length > 0;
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
  const listed = [...new Set([...PING_USERS, ...(await pingList(ctx, guild, type))])].slice(0, PING_MAX);
  const ids = await stillStaff(ctx, core, guild, listed, type, PING_MAX);
  if (ids.length || (OWNER_FALLBACK === "no-staff-channel" && staffChannel)) return { ids, owner: false };
  return { ids: [(await ctx.discord.getServer(guild)).owner], owner: true };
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

/** What staff are told, or done, again later from a timer (its data): the bus's ping and close, a move, a reopen, and the lock on a closed ticket. */
export interface Again { do: "ping" | "moved" | "reopened" | "lock" | "close"; user?: string; old?: string; text?: string; reason?: string; outcome?: string }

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
      refused.push(`${roleMention(role)}: ${errorText(error)}`);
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

export const join: Action = async (event, ctx, core, t) => {
  const user = event.user.id, where = { channel: channelMention(t.channel_id) };
  const roles = (await core.member(t.guild_id, user))?.roles ?? [];
  let said = fill(TEXT.alreadyIn, where);
  if (t.kind === "channel" && hasAnyRole(roles, handlersOf(await core.settings(t.guild_id), t.type))) said = fill(TEXT.canSee, where);
  else if (!t.joined.includes(user)) {
    const refused = await letIn(ctx, t, user);
    said = refused ? fill(TEXT.cantAddOther, { why: refused }) : fill(TEXT.joined, where);
  }
  await answerWithOffer(ctx, t.guild_id, user, t.type, said);
};

/** CLAIM_LOCKS: a claimed channel ticket is read-only for the other handlers; `claimer` null opens it to them again. */
async function lockClaim(ctx: Ctx, core: TicketsCore, t: Ticket, claimer: string | null): Promise<void> {
  if (!CLAIM_LOCKS || t.kind !== "channel") return;
  const perms: ChannelPermissions = claimer ? { allow: ["view", "history"], deny: ["send"] } : { allow: ["view", "send", "history"] };
  for (const role of handlersOf(await core.settings(t.guild_id), t.type)) await ctx.discord.setPermissions(t.channel_id, { role }, perms).catch(() => undefined);
  if (claimer) await ctx.discord.setPermissions(t.channel_id, { user: claimer }, { allow: ["view", "send", "history"] }).catch(() => undefined);
}

/** Someone has the ticket now: in its thread, both cards say so, and the member is told. A channel is locked last: a busy Discord before that undoes the claim, and a lock would stay. */
async function haveIt(ctx: Ctx, core: TicketsCore, t: Ticket, user: string): Promise<void> {
  if (t.kind === "thread") await letIn(ctx, t, user);
  await refreshCards(ctx, core, t);
  await sendIn(ctx, core, t, fill(TEXT.helpingNow, { opener: userMention(t.opener_id), staff: named(t, user) }));
  await lockClaim(ctx, core, t, user);
}

/** Claim, from either card: a conditional write, so two claims can't both win; the loser may take it over. */
export const claim: Action = async (event, ctx, core, t) => {
  const user = event.user.id;
  if (t.claimed_by === user) return tell(ctx, TEXT.yours);
  if (t.claimed_by || !(await save(ctx, t, { claimed_by: user }, "unclaimed"))) {
    const holder = t.claimed_by || (await ticketIn(ctx, t.guild_id, t.channel_id))?.claimed_by || user;
    const take = row(button(`tickets:take:${t.number}`, TEXT.takeOver));
    return void (await ctx.reply(card({ text: fill(TEXT.hasIt, { staff: userMention(holder) }), rows: [take], ephemeral: true })));
  }
  await haveIt(ctx, core, t, user);
  await answerWithOffer(ctx, t.guild_id, user, t.type, "");
};

/** Take it over: the presser becomes the claimer, and the one before is told under the staff card. */
export const take: Action = async (event, ctx, core, t) => {
  const user = event.user.id, before = t.claimed_by;
  await save(ctx, t, { claimed_by: user });
  await haveIt(ctx, core, t, user);
  if (before && before !== user && t.staff_channel_id) {
    const said = fill(TEXT.tookOver, { old: userMention(before), staff: userMention(user), type: typeName(t), number: t.number });
    await core.post({ guild: t.guild_id, channel: t.staff_channel_id, purpose: "staff" }, said);
  }
  await tell(ctx, TEXT.yours);
};

export const unclaim: Action = async (event, ctx, core, t) => {
  await save(ctx, t, { claimed_by: "" });
  await lockClaim(ctx, core, t, null);
  await refreshCards(ctx, core, t);
  await tell(ctx, TEXT.unclaimed);
};

/** A staff note (the Note form): on the staff card and in the transcript, never shown to the member. */
export const note: Action = async (event, ctx, core, t) => {
  const text = fitText((event.fields?.note ?? "").trim(), 1000);
  if (!text) return;
  await save(ctx, t, { notes: [...t.notes, { by: event.user.id, name: event.user.name, at: Date.now(), text }] });
  await refreshCards(ctx, core, t);
  await tell(ctx, TEXT.noteSaved);
};

/** Priority, from the staff card's select: staff's choice sticks (a later triage leaves it), and reminders follow it. */
export const prioritize: Action = async (event, ctx, core, t) => {
  const priority = Number(event.values?.[0]);
  if (!PRIORITIES[priority]) return;
  await save(ctx, t, { priority, priority_by: "staff" });
  await refreshCards(ctx, core, t);
  await setCheck(ctx, core, t);
};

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
export const move: Action = async (event, ctx, core, t) => {
  const s = await core.settings(t.guild_id);
  const to = typeOf(event.values?.[0] ?? "");
  if (!to) return moveCard(ctx, s, t);
  if (to.id === t.type) return;
  const old = typeName(t), oldHandlers = handlersOf(s, t.type), newHandlers = handlersOf(s, to.id), now = Date.now();
  // Discord allows two renames in 10 minutes, and the bot renames only here.
  const rename = now - t.renamed_at > 10 * 60_000;
  const claimed = t.claimed_by && (await isTicketStaff(ctx, core, t.guild_id, t.claimed_by, to.id)) ? t.claimed_by : "";
  const { ids } = await pingedFor(ctx, core, t.guild_id, to.id, !!t.staff_channel_id);
  const renamedBefore = t.renamed_at;
  await save(ctx, t, { type: to.id, type_name: to.name, pinged: ids, claimed_by: claimed, renamed_at: rename ? now : t.renamed_at });
  // First what is safe to repeat, so a busy Discord throws and the move is pressed again: with no staff channel the new
  // team is let into a thread (as a new ticket does, or the ping below names only "Staff"), a channel's access.
  if (t.kind === "thread" && !t.staff_channel_id) for (const id of ids.slice(0, 9).filter(found => !isIn(t, found))) await letIn(ctx, t, id);
  const name = fill(NAME_FORMAT, { type: to.id, number: t.number, user: t.opener_name }).slice(0, 100);
  // Discord limits renames (two in 10 minutes, by anyone): if it won't, in any way, the old name stays and the move goes on.
  const renamed = rename && await (t.kind === "thread" ? ctx.discord.editThread(t.channel_id, { name }) : ctx.discord.editChannel(t.channel_id, { name })).then(() => true, () => false);
  if (rename && !renamed) await save(ctx, t, { renamed_at: renamedBefore });
  if (t.kind === "channel") {
    const allow: ChannelPermissions = { allow: ["view", "send", "history"] };
    const changes: Array<[string, ChannelPermissions | null]> = [...oldHandlers.filter(role => !newHandlers.includes(role)).map(role => [role, null] as [string, null]), ...newHandlers.map(role => [role, allow] as [string, ChannelPermissions])];
    await setAccess(ctx, core, t.guild_id, t.channel_id, changes, "move");
  }
  // Then what is said: the first of it can't be taken back, so after it nothing throws busy.
  await sendIn(ctx, core, t, fill(TEXT.moved, { type: to.name }));
  await refreshCards(ctx, core, t);
  await notifyAfter(ctx, core, t, { do: "moved", old });
  await tell(ctx, renamed ? fill(TEXT.movedAnswer, { type: to.name }) : TEXT.movedKeepsName);
};

/** `/ticket add-member` and `remove-member`, in a ticket: staff (and the opener with MEMBERS_MAY_ADD). */
export async function memberCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  const user = String(event.options.member ?? ""), adding = event.name === "add-member";
  const t = event.guild ? await ticketIn(ctx, event.guild, event.channel, true) : null;
  if (!t) return tell(ctx, TEXT.outside);
  const may = (MEMBERS_MAY_ADD && event.user.id === t.opener_id) || (await isTicketStaff(ctx, core, t.guild_id, event.user.id, t.type));
  if (!may) return tell(ctx, TEXT.onlyStaff);
  if (event.resolved?.users?.[user]?.bot) return tell(ctx, TEXT.botMember);
  if (!adding && user === t.opener_id) return tell(ctx, TEXT.isOpener);
  try {
    await (adding ? addToTicket(ctx, t, user) : ctx.discord.removeMember(t.channel_id, user));
  } catch (error) {
    if (isBusy(error)) throw error;
    const thread = adding && t.kind === "thread";
    return tell(ctx, thread ? fill(TEXT.cantAdd, { user: userMention(user), channel: channelMention(t.parent_id) }) : fill(TEXT.cantAddOther, { why: errorText(error) }));
  }
  const members = adding ? [...new Set([...t.members, user])] : t.members.filter(id => id !== user);
  await save(ctx, t, { members, joined: t.joined.filter(id => id !== user) });
  // Someone taken out is named in words: a mention would add them to the thread again.
  const who = adding ? userMention(user) : escapeMarkdown(event.resolved?.users?.[user]?.name ?? TEXT.someone);
  await orBusy(ctx.reply(fill(adding ? TEXT.added : TEXT.removed, { user: who, by: userMention(event.user.id) })));
}

/** Ping me: the presser's pings on (or off) for every type they handle now. What to tell them. */
export async function pingMe(event: InteractionEvent, ctx: Ctx, core: TicketsCore): Promise<string> {
  const guild = event.guild!, user = event.user.id;
  const types = await typesHandled(ctx, core, guild, user);
  if (!types.length) return TEXT.noTypes;
  const on = (await pingRows(ctx, guild, user)).some(found => found.on === 1 && types.includes(found.type));
  await setPings(ctx, guild, user, types, !on);
  const names = (ids: readonly string[]) => joinList(ids.map(id => typeOf(id)?.name ?? id));
  if (!on) return fill(TEXT.pingOn, { types: names(types) });
  const alone: string[] = [];
  for (const type of types) if (!PING_USERS.length && !(await pingList(ctx, guild, type)).length) alone.push(type);
  return alone.length ? fill(TEXT.pingOffOwner, { types: names(alone) }) : TEXT.pingOff;
}
