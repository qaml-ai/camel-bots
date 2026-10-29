// Staff's side: who counts as staff (isTicketStaff), who is pinged for a new ticket, telling staff about a ticket, and
// what staff do on one: Join, Claim, Take it over, Unclaim, Note, Move, Priority, add and remove members, and Ping me.
// Buttons and selects have no `requires`, so each checks the person itself.
import type { ChannelPermissions, CommandEvent, Ctx, InteractionEvent, Message } from "camel-bots";
import { card, channelMention, errorText, fitText, hasAnyRole, joinList, privately, roleMention, userMention } from "../core/index.ts";
import { CLAIM_LOCKS, MEMBERS_MAY_ADD, NAME_FORMAT, OWNER_FALLBACK, PING_MAX, PING_USERS, PRIORITIES, TEXT, TICKET_TYPES } from "./config.ts";
import { teamOf, type TicketSettings, type TicketsCore } from "./settings.ts";
import { dropPing, getState, openTicketIn, pingList, pingRows, setPings, updateTicket, type Ticket } from "./store.ts";
import { fill, joinClaimRow, mentions, pingMeButton, refreshCards, sendIn, typeName, typeOf } from "./cards.ts";
import { setCheck } from "./timers.ts";

const ALL_TYPES = TICKET_TYPES.map(type => type.id);

/** The roles that handle a type: its own team when set, else Ticket staff. */
export function handlersOf(s: TicketSettings, type: string): string[] {
  const team = teamOf(s, type);
  return team.length ? team : s.staffRoles;
}

/**
 * The types (of `among`) someone handles: every one for the owner and General's staff roles; those whose handlers'
 * roles they have; and, while Ticket staff is empty, every one for whoever posted the panel. One fetchMember.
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

/** Who is pinged for a new ticket of a type: its ping list, else the server's owner, so a ticket always reaches someone. */
export async function pingedFor(ctx: Ctx, guild: string, type: string, staffChannel: boolean): Promise<{ ids: string[]; owner: boolean }> {
  const ids = [...new Set([...PING_USERS, ...(await pingList(ctx, guild, type))])].slice(0, PING_MAX);
  if (ids.length || (OWNER_FALLBACK === "no-staff-channel" && staffChannel)) return { ids, owner: false };
  return { ids: [(await ctx.discord.getServer(guild)).owner], owner: true };
}

/** Those of `ids` who are still staff for the type (9 at most): a ping-list row of someone who isn't is deleted. */
export async function stillStaff(ctx: Ctx, core: TicketsCore, guild: string, ids: readonly string[], type: string): Promise<string[]> {
  const kept: string[] = [];
  for (const id of ids.slice(0, 9)) {
    if (await isTicketStaff(ctx, core, guild, id, type)) kept.push(id);
    else await dropPing(ctx, guild, id, type);
  }
  return kept;
}

/** The Ping a role setting's mention, or "" (none set, or a role the server doesn't let anyone mention). */
export async function rolePing(ctx: Ctx, guild: string, s: TicketSettings): Promise<string> {
  if (!s.pingRole) return "";
  const role = (await ctx.discord.listRoles(guild).catch(() => [])).find(found => found.id === s.pingRole);
  return role && !role.mentionable ? "" : roleMention(s.pingRole);
}

/** Tell staff about a ticket: under its staff card in the staff channel, else (none, or it refuses) in the ticket. */
export async function notify(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, inStaff: Message, inTicket: Message, purpose = "remind"): Promise<void> {
  if (t.staff_channel_id && (await core.post({ guild, channel: t.staff_channel_id, purpose }, inStaff)).ok) return;
  await sendIn(ctx, core, guild, t, inTicket);
}

/** Ping the people on a ticket that needs a person (the AI handed off, the member asked for one). */
export async function pingStaff(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, inTicket: string = TEXT.needsPerson): Promise<void> {
  const people = mentions(t.pinged, await rolePing(ctx, guild, await core.settings(guild)));
  const values = { people, type: typeName(t), number: t.number };
  await notify(ctx, core, guild, t, { content: fill(TEXT.needsPerson, values), components: [joinClaimRow(t.number)] }, fill(inTicket, values), "staff");
}

/** Into a ticket's thread (unarchived first: Discord adds nobody to an archived one) or channel. */
export async function addToTicket(ctx: Ctx, t: Ticket, user: string, fresh = false): Promise<void> {
  if (t.kind === "thread" && !fresh) await ctx.discord.editThread(t.channel_id, { archived: false });
  await ctx.discord.addMember(t.channel_id, user);
}

/** A staff click's ticket check: open, and theirs to handle. False once it has said why not. */
async function mayHandle(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket, refusal: string = TEXT.onlyStaff): Promise<boolean> {
  if (!(await isTicketStaff(ctx, core, event.guild!, event.user.id, t.type))) await ctx.reply(privately(refusal));
  else if (t.status !== "open") await ctx.reply(privately(TEXT.ticketClosed));
  else return true;
  return false;
}

/** A private answer; on someone's first Join or Claim it also offers Ping me, once per person. */
async function answerWithOffer(ctx: Ctx, guild: string, user: string, type: string, text: string | null): Promise<void> {
  if ((await pingRows(ctx, guild, user)).length) {
    if (text) await ctx.reply(privately(text));
    return;
  }
  await setPings(ctx, guild, user, [type], false, true);
  await ctx.reply(card({ text: [text ?? "", TEXT.offerPing], rows: [{ type: "row", components: [pingMeButton("secondary")] }], ephemeral: true }));
}

/** Staff in a thread they joined, claimed or were added to: kept so Join knows. */
async function noteJoined(ctx: Ctx, guild: string, t: Ticket, user: string): Promise<void> {
  if (t.joined.includes(user)) return;
  t.joined = [...t.joined, user];
  await updateTicket(ctx, guild, t.number, { joined: t.joined });
}

export async function join(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await mayHandle(event, ctx, core, t, TEXT.onlyStaffJoin))) return;
  const guild = event.guild!, user = event.user.id, where = { channel: channelMention(t.channel_id) };
  const roles = (await core.member(guild, user))?.roles ?? [];
  let said: string;
  if (t.kind === "channel" && hasAnyRole(roles, handlersOf(await core.settings(guild), t.type))) said = fill(TEXT.canSee, where);
  else if (t.joined.includes(user)) said = fill(TEXT.alreadyIn, where);
  else {
    try { await addToTicket(ctx, t, user); } catch (error) { return void (await ctx.reply(privately(fill(TEXT.cantAddOther, { why: errorText(error) })))); }
    await noteJoined(ctx, guild, t, user);
    said = fill(TEXT.joined, where);
  }
  await answerWithOffer(ctx, guild, user, t.type, said);
}

/** CLAIM_LOCKS: a claimed channel ticket is read-only for the other handlers; `claimer` null opens it to them again. */
async function lockClaim(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, claimer: string | null): Promise<void> {
  if (!CLAIM_LOCKS || t.kind !== "channel") return;
  const perms: ChannelPermissions = claimer ? { allow: ["view", "history"], deny: ["send"] } : { allow: ["view", "send", "history"] };
  for (const role of handlersOf(await core.settings(guild), t.type)) await ctx.discord.setPermissions(t.channel_id, { role }, perms).catch(() => undefined);
  if (claimer) await ctx.discord.setPermissions(t.channel_id, { user: claimer }, { allow: ["view", "send", "history"] }).catch(() => undefined);
}

/** Claim, from the welcome card or the staff card: a conditional update, so two claims can't both win. */
export async function claim(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await mayHandle(event, ctx, core, t, TEXT.onlyStaffClaim))) return;
  const guild = event.guild!, user = event.user.id;
  if (t.claimed_by === user) return void (await ctx.reply(privately(TEXT.yours)));
  const won = !t.claimed_by && (await updateTicket(ctx, guild, t.number, { claimed_by: user }, "unclaimed"));
  if (!won) {
    const holder = t.claimed_by || (await openTicketIn(ctx, guild, t.channel_id))?.claimed_by || user;
    await ctx.reply(card({ text: fill(TEXT.hasIt, { staff: userMention(holder) }), ephemeral: true, rows: [{ type: "row", components: [{ type: "button", customId: `tickets:take:${t.number}`, label: TEXT.takeOver, style: "secondary" }] }] }));
    return;
  }
  await haveIt(ctx, core, guild, t, user);
  await answerWithOffer(ctx, guild, user, t.type, null);
}

/** Someone has the ticket now: in its thread, both cards say so, and the member is told. */
async function haveIt(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, user: string): Promise<void> {
  t.claimed_by = user;
  if (t.kind === "thread" && !t.joined.includes(user)) {
    await addToTicket(ctx, t, user).then(() => noteJoined(ctx, guild, t, user), error => core.log(`ticket #${t.number}: couldn't add the claimer: ${errorText(error)}`));
  }
  await lockClaim(ctx, core, guild, t, user);
  await refreshCards(ctx, core, guild, t);
  await sendIn(ctx, core, guild, t, fill(TEXT.helpingNow, { opener: userMention(t.opener_id), staff: userMention(user) }));
}

/** Take it over: the presser becomes the claimer, and the one before is told under the staff card. */
export async function take(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await mayHandle(event, ctx, core, t))) return;
  const guild = event.guild!, user = event.user.id, before = t.claimed_by;
  await updateTicket(ctx, guild, t.number, { claimed_by: user });
  await haveIt(ctx, core, guild, t, user);
  if (before && before !== user && t.staff_channel_id) {
    await core.post({ guild, channel: t.staff_channel_id, purpose: "staff" }, fill(TEXT.tookOver, { old: userMention(before), staff: userMention(user), type: typeName(t), number: t.number }));
  }
  await ctx.reply(privately(TEXT.yours));
}

export async function unclaim(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await mayHandle(event, ctx, core, t))) return;
  t.claimed_by = "";
  await updateTicket(ctx, event.guild!, t.number, { claimed_by: "" });
  await lockClaim(ctx, core, event.guild!, t, null);
  await refreshCards(ctx, core, event.guild!, t);
  await ctx.reply(privately(TEXT.unclaimed));
}

/** A staff note (the Note form): on the staff card and in the transcript, never shown to the member. */
export async function note(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await mayHandle(event, ctx, core, t))) return;
  const text = fitText((event.fields?.note ?? "").trim(), 1000);
  if (!text) return;
  t.notes = [...t.notes, { by: event.user.id, name: event.user.name, at: Date.now(), text }];
  await updateTicket(ctx, event.guild!, t.number, { notes: t.notes });
  await refreshCards(ctx, core, event.guild!, t);
  await ctx.reply(privately(TEXT.noteSaved));
}

/** Priority, from the staff card's select: staff's choice sticks (a later triage leaves it), and reminders follow it. */
export async function prioritize(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  const priority = Number(event.values?.[0]);
  if (!Number.isInteger(priority) || !PRIORITIES[priority] || !(await mayHandle(event, ctx, core, t))) return;
  Object.assign(t, { priority, priority_by: "staff" });
  await updateTicket(ctx, event.guild!, t.number, { priority, priority_by: "staff" });
  await refreshCards(ctx, core, event.guild!, t);
  await setCheck(ctx, core, event.guild!, t);
}

/** Move: the button shows a private select of the other types; picking one moves the ticket there. */
export async function move(event: InteractionEvent, ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (!(await mayHandle(event, ctx, core, t))) return;
  const guild = event.guild!;
  const s = await core.settings(guild);
  const to = typeOf(event.values?.[0] ?? "");
  if (!to) {
    const roles = await ctx.discord.listRoles(guild).catch(() => []);
    const team = (type: string) => joinList(handlersOf(s, type).map(id => roles.find(role => role.id === id)?.name ?? "").filter(Boolean)) || TEXT.ticketStaff;
    await ctx.reply(card({
      title: fill(TEXT.moveTitle, { number: t.number }), ephemeral: true,
      rows: [{ type: "row", components: [{ type: "select", customId: `tickets:move:${t.number}`, placeholder: TEXT.movePick,
        options: TICKET_TYPES.filter(type => type.id !== t.type).slice(0, 25).map(type => ({ label: fitText(`${type.emoji} ${type.name}`, 100), value: type.id, description: fitText(team(type.id), 100) })) }] }],
    }));
    return;
  }
  if (to.id === t.type) return;
  const old = typeName(t), oldHandlers = handlersOf(s, t.type), now = Date.now();
  const rename = now - t.renamed_at > 10 * 60_000;
  const keepClaim = !!t.claimed_by && (await isTicketStaff(ctx, core, guild, t.claimed_by, to.id));
  const { ids } = await pingedFor(ctx, guild, to.id, !!t.staff_channel_id);
  Object.assign(t, { type: to.id, type_name: to.name, pinged: ids, claimed_by: keepClaim ? t.claimed_by : "", ...(rename ? { renamed_at: now } : {}) });
  await updateTicket(ctx, guild, t.number, { type: t.type, type_name: t.type_name, pinged: ids, claimed_by: t.claimed_by, renamed_at: t.renamed_at });
  const name = fill(NAME_FORMAT, { type: to.id, number: t.number, user: t.opener_name }).slice(0, 100);
  if (rename) {
    await (t.kind === "thread" ? ctx.discord.editThread(t.channel_id, { name }) : ctx.discord.editChannel(t.channel_id, { name }))
      .catch(error => core.log(`ticket #${t.number}: not renamed: ${errorText(error)}`));
  }
  if (t.kind === "channel") {
    for (const role of oldHandlers) await ctx.discord.setPermissions(t.channel_id, { role }, null).catch(() => undefined);
    for (const role of handlersOf(s, to.id)) await ctx.discord.setPermissions(t.channel_id, { role }, { allow: ["view", "send", "history"] }).catch(() => undefined);
  }
  await sendIn(ctx, core, guild, t, fill(TEXT.moved, { type: to.name }));
  await refreshCards(ctx, core, guild, t);
  const ping = fill(TEXT.movedPing, { old, number: t.number, type: to.name, people: mentions(ids, await rolePing(ctx, guild, s)) });
  await notify(ctx, core, guild, t, ping, ping, "staff");
  await ctx.reply(privately(rename ? fill(TEXT.movedAnswer, { type: to.name }) : TEXT.movedKeepsName));
}

/** `/ticket add-member` and `remove-member`, in a ticket: staff (and the opener with MEMBERS_MAY_ADD). */
export async function memberCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  const guild = event.guild;
  const t = guild ? await openTicketIn(ctx, guild, event.channel) : null;
  const user = String(event.options.member ?? "");
  if (!guild || !t) return void (await ctx.reply(privately(TEXT.outside)));
  const may = (MEMBERS_MAY_ADD && event.user.id === t.opener_id) || (await isTicketStaff(ctx, core, guild, event.user.id, t.type));
  if (!may) return void (await ctx.reply(privately(TEXT.onlyStaff)));
  if (event.resolved?.users?.[user]?.bot) return void (await ctx.reply(privately(TEXT.botMember)));
  const adding = event.name === "add-member";
  if (!adding && user === t.opener_id) return void (await ctx.reply(privately(TEXT.isOpener)));
  try {
    if (adding) await addToTicket(ctx, t, user);
    else await ctx.discord.removeMember(t.channel_id, user);
  } catch (error) {
    const said = adding && t.kind === "thread" ? fill(TEXT.cantAdd, { user: userMention(user), channel: channelMention(t.parent_id) }) : fill(TEXT.cantAddOther, { why: errorText(error) });
    return void (await ctx.reply(privately(said)));
  }
  const members = adding ? [...new Set([...t.members, user])] : t.members.filter(id => id !== user);
  await updateTicket(ctx, guild, t.number, { members, joined: t.joined.filter(id => id !== user) });
  await ctx.reply(fill(adding ? TEXT.added : TEXT.removed, { user: userMention(user), by: userMention(event.user.id) }));
}

/**
 * Ping me: the presser's pings on (or off) for every type they handle now. On the queue card it edits the card
 * (`tickets:pingme:q`); elsewhere it answers privately.
 */
export async function pingMe(event: InteractionEvent, ctx: Ctx, core: TicketsCore): Promise<string> {
  const guild = event.guild!, user = event.user.id;
  const types = await typesHandled(ctx, core, guild, user);
  if (!types.length) return TEXT.noTypes;
  const on = (await pingRows(ctx, guild, user)).some(row => row.on === 1 && types.includes(row.type));
  await setPings(ctx, guild, user, types, !on);
  const names = (ids: readonly string[]) => joinList(ids.map(id => typeOf(id)?.name ?? id));
  if (!on) return fill(TEXT.pingOn, { types: names(types) });
  const alone: string[] = [];
  for (const type of types) if (!PING_USERS.length && !(await pingList(ctx, guild, type)).length) alone.push(type);
  return alone.length ? fill(TEXT.pingOffOwner, { types: names(alone) }) : TEXT.pingOff;
}
