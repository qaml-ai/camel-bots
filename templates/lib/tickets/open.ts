// Opening a ticket, from every way in: a panel button (after its form), the panel's select, the same button on another
// module's message, the help desk's hand-off, `/ticket open`, and `tickets:open` on the bus. The checks (cheapest
// first), then a private thread or channel, the welcome card, the staff card and its pings, the triage, the check
// timer, and `tickets:opened`. A ticket that can't open says why, honestly, and staff are told how to fix it.
import type { Attachment, BotFile, CommandEvent, Ctx, InteractionEvent, Row } from "camel-bots";
import { card, channelMention, classifyRefusal, errorText, fitText, hasAnyRole, isBusy, joinList, timestamp, userMention, type Answers, type Timer } from "../core/index.ts";
import { BURST, COOLDOWN_MS, FILE_MAX, FILE_TYPES, FILES_MAX, NAME_FORMAT, PANELS, TEXT, type TicketType } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { cooldownLeft, getState, getTicket, info, insertTicket, listPanels, openOf, pingList, save, saveState, savePanel, type Answer, type State, type Ticket } from "./store.ts";
import { aiHour, answerBlocks, fill, fillInCard, isIn, mentions, noPings, orNull, panelMessage, panelRows, panelVersion, sendIn, staffCard, tell, typeOf, welcomeCard } from "./cards.ts";
import { addToTicket, handlersOf, notify, pingedFor, rolePing } from "./staff.ts";
import { hasFaq, recentOpens } from "./ai.ts";
import { setCheck } from "./timers.ts";
import { utf8 } from "./transcript.ts";

export interface OpenRequest {
  guild: string;
  user: { id: string; name: string };
  type: string;
  /** Where it was asked from: the click's channel, or the module's `channel`. */
  channel: string | null;
  answers: Answer[];
  /** It came from a form (its answers are shown back when it's refused), with its file fields' files. */
  form?: boolean;
  files?: Attachment[];
  /** Another module's (tickets:open): its id, key, heading, lines and row. */
  from?: string; ref?: string; heading?: string; lines?: string[]; rows?: Row[];
  /** The first text for the triage when it isn't the answers (the help desk's question): no AI first answer then. */
  question?: string;
  /** Answer the event; false: the emitting module answers it. */
  answer: boolean;
}
type Result = Answers["tickets:open"];

/** A thread goes in the panel channel that offers its type (the clicked one first); a type on no panel, where it was asked. */
async function parentFor(ctx: Ctx, guild: string, type: string, asked: string | null): Promise<string | null> {
  const panels = await listPanels(ctx, guild);
  const offering = panels.filter(panel => PANELS.find(found => found.id === panel.panel_id)?.types.includes(type));
  return offering.find(panel => panel.channel_id === asked)?.channel_id ?? offering[0]?.channel_id ?? asked ?? panels[0]?.channel_id ?? null;
}

/** What the member is told and the Tickets page's fix, from what Discord said (a busy Discord is handled before this). */
function refusal(error: unknown, kind: string, where: string): { member: string; fix: string } {
  const said = errorText(error), member = fill(TEXT.noPermission, { channel: where });
  if (/maximum|too many|30013|30005/i.test(said)) return { member: TEXT.tooMany, fix: TEXT.fixFull };
  if (/forum|announcement|text channel/i.test(said)) return { member, fix: TEXT.fixNotText };
  if (kind === "channel") return { member, fix: TEXT.fixChannels };
  const permission = classifyRefusal(said) === "no_access" ? "View Channel" : /Missing Permissions:\s*([A-Za-z ]+)/i.exec(said)?.[1]?.trim() || "Create Private Threads and Send Messages in Threads";
  return { member, fix: fill(TEXT.fixPermission, { permission, channel: where }) };
}

/**
 * A ticket channel in the category, or in its overflow ("Tickets 2", then 3) once Discord's 50 there are full. The
 * category is tried first every time, so tickets go back to it when closed ones have been deleted.
 */
async function makeChannel(ctx: Ctx, core: TicketsCore, guild: string, s: TicketSettings, state: State, options: Parameters<Ctx["discord"]["createChannel"]>[0]) {
  const categories = s.category ? [s.category, ...state.overflow] : [undefined];
  let full: unknown;
  for (const category of categories) {
    try {
      return { id: (await ctx.discord.createChannel({ ...options, category })).id, parent: category ?? "" };
    } catch (error) {
      if (!s.category || isBusy(error) || !/category|30013/i.test(errorText(error))) throw error;
      full = error;
    }
  }
  if (!s.category || state.overflow.length >= 2) throw full;
  const name = `${(await ctx.discord.getChannel(s.category)).name} ${state.overflow.length + 2}`;
  const made = (await ctx.discord.createChannel({ name, type: "category", private: false })).id;
  await saveState(ctx, guild, { overflow: [...state.overflow, made] });
  await core.problem(guild, "overflow", fill(TEXT.overflow, { category: channelMention(s.category), overflow: channelMention(made) }));
  return { id: (await ctx.discord.createChannel({ ...options, category: made })).id, parent: made };
}

/** The thread or channel for a new ticket, with its opener (and the pinged let in, `addNow`). Throws as Discord refuses. */
async function makePlace(ctx: Ctx, core: TicketsCore, req: OpenRequest, s: TicketSettings, state: State, type: TicketType, name: string, parent: string, addNow: string[]) {
  const members = [req.user.id, ...addNow];
  if (s.where === "thread") return { id: (await ctx.discord.createThread(parent, { name, private: true, autoArchive: 10080, members: members.slice(0, 10) })).id, parent };
  return makeChannel(ctx, core, req.guild, s, state, {
    name, topic: fill(TEXT.channelTopic, { type: type.name, name: req.user.name }), members: members.slice(0, 24),
    roles: handlersOf(s, type.id).slice(0, 24 - Math.min(24, members.length)), permissions: [{ user: req.user.id, allow: ["attach", "embed", "history"] }],
  });
}

/** The most a fetched text file's body holds (ctx.fetch), and the time a fetch is given (it waits up to 10 s). */
const TEXT_MAX = 1024 * 1024, FETCH_ROOM_MS = 15_000;

/**
 * Files a form's file fields brought: kept on the welcome card when a message may carry them (FILE_TYPES, FILE_MAX each,
 * FILES_MAX in all, counted before any is fetched); the rest are listed for the member to post themselves. The place is
 * made by now, so no fetch error may throw (a slow or busy Discord is "fetch failed" or "timed out"): that file isn't kept.
 */
async function keepFiles(ctx: Ctx, core: TicketsCore, files: readonly Attachment[] = []): Promise<{ kept: BotFile[]; tooBig: string[] }> {
  const kept: BotFile[] = [], tooBig: string[] = [];
  let room = FILES_MAX;
  for (const file of files.slice(0, 10)) {
    // An empty file has nothing to keep, and nothing the member needs to post themselves.
    if (file.size === 0) continue;
    const fits = FILE_TYPES.test(file.name) && file.size <= Math.min(FILE_MAX, room) && core.timeLeft() > FETCH_ROOM_MS;
    const res = fits ? await ctx.fetch(file.url).catch(() => null) : null;
    // A picture, PDF or sound comes as `file`; a text file (.txt, .log, .json…) as `body`, with no `file`.
    const got: BotFile | null = !res?.ok ? null : res.file ?? (res.body && file.size <= TEXT_MAX ? { name: file.name, data: utf8(res.body), contentType: "text/plain" } : null);
    if (got) { kept.push({ ...got, name: file.name }); room -= file.size; } else tooBig.push(file.name);
  }
  return { kept, tooBig };
}

/** Why someone can't open this ticket now, or "" (the checks, cheapest first; the cooldown last). */
async function refuseOpen(ctx: Ctx, core: TicketsCore, req: OpenRequest, type: TicketType, s: TicketSettings, raided: boolean): Promise<{ text: string; back?: boolean; timedOut?: boolean }> {
  const open = await openOf(ctx, req.guild, req.user.id, type.id);
  if (open.length >= s.maxOpen) return { text: fill(TEXT.hasOpen, { type: type.name, where: joinList(open.map(t => channelMention(t.channel_id)), "or") }), back: true };
  if (raided) {
    await core.problem(req.guild, "burst", TEXT.burstProblem);
    return { text: TEXT.burst };
  }
  const raid = await core.raid.get(req.guild);
  let timedOut = false;
  if (s.blockedRole || raid || req.from || type.rolesNeeded?.length) {
    const member = await core.member(req.guild, req.user.id);
    if (!member) return { text: fill(TEXT.notMember, { server: (await ctx.discord.getServer(req.guild)).name }) };
    if (s.blockedRole && member.roles.includes(s.blockedRole)) return { text: TEXT.blocked };
    if (type.rolesNeeded?.length && !hasAnyRole(member.roles, type.rolesNeeded)) return { text: fill(TEXT.needsRole, { type: type.name }) };
    if (raid && member.joinedAt > raid.since) return { text: TEXT.raid };
    timedOut = (member.timedOutUntil ?? 0) > Date.now();
  }
  // Only looked at: the wait starts when the ticket is open (openTicket), not when a try is refused or fails.
  const wait = await cooldownLeft(ctx, req.guild, req.user.id);
  return wait ? { text: fill(TEXT.cooldown, { when: timestamp(Date.now() + wait) }), back: true } : { text: "", timedOut };
}

/** Open a ticket: every check, the place, both cards and the pings. What another module's `tickets:open` answers. */
export async function openTicket(ctx: Ctx, core: TicketsCore, req: OpenRequest): Promise<Result> {
  const guild = req.guild, now = Date.now(), type = typeOf(req.type);
  const s = await core.settings(guild), state = await getState(ctx, guild);
  const refuse = async (text: string, back = false): Promise<Result> => {
    // A form opens before the bot runs: a refused one shows what they wrote, so nothing is lost.
    const wrote = back && req.form ? `\n\n${TEXT.copyBack}\n${req.answers.map(found => noPings(found.value).replace(/^/gm, "> ")).join("\n")}` : "";
    if (req.answer) await tell(ctx, text + wrote);
    return { refused: text };
  };
  if (!type) return refuse(TEXT.typeGone);
  const parent = s.where === "thread" ? await parentFor(ctx, guild, type.id, req.channel) : s.category ?? "";
  if (!parent && s.where === "thread") return refuse(TEXT.notSetUp);
  const recent = recentOpens(state);
  const refused = await refuseOpen(ctx, core, req, type, s, recent.length >= BURST);
  if (refused.text) return refuse(refused.text, refused.back);

  const number = state.next_number;
  const pinged = await pingedFor(ctx, core, guild, type.id, !!s.logChannel);
  // With no staff channel, the pinged (staff for this type, a thread holds 10) are let in at once and pinged there.
  const addNow = s.logChannel ? [] : pinged.ids.slice(0, 9);
  const name = fill(NAME_FORMAT, { type: type.id, number, user: req.user.name }).slice(0, 100);
  let place: { id: string; parent: string };
  try {
    place = await makePlace(ctx, core, req, s, state, type, name, parent!, addNow);
  } catch (error) {
    // Discord or camel said wait: not a refusal. Staff hear nothing, and the member may press the button again in a moment.
    if (isBusy(error)) return refuse(TEXT.busy, true);
    // The one thing staff can't find out by themselves: the member is asked to pass it on, and the page has the fix.
    const said = refusal(error, s.where, channelMention(parent || req.channel || ""));
    core.log(`couldn't open ${name}: ${errorText(error)}`);
    await core.problem(guild, "open", said.fix);
    const alert = `${fill(TEXT.failAlert, { user: userMention(req.user.id), type: type.name, fix: said.fix })} ${mentions(pinged.ids)}`;
    if (s.logChannel) await core.post({ guild, channel: s.logChannel, purpose: "staff" }, alert);
    return refuse(said.member);
  }

  // Stored first (Discord's actions aren't undone), then the files fetched and everything shown. The place exists now and
  // Discord can't take it back, so from here nothing may throw busy: core would undo the writes, the place would stay,
  // and the next press would make a second one. A busy step is tried again by a timer (finishOpen).
  const question = req.question ?? req.answers.map(found => `${found.label}: ${found.value}`).join("\n");
  const aiOff = state.ai_off_day === aiHour() || s.ai === "off";
  const mayAnswer = !!question && !aiOff && !req.question && !req.from && type.ai !== false && s.ai === "answer" && recent.length + 1 < BURST && (await hasFaq(ctx, core, guild, s));
  await insertTicket(ctx, guild, number, {
    type: type.id, type_name: type.name, opener_id: req.user.id, opener_name: req.user.name, kind: s.where, channel_id: place.id, parent_id: place.parent,
    answers: req.answers, members: [req.user.id], joined: addNow, pinged: pinged.ids, from_module: req.from, ref: req.ref,
    extra: { heading: req.heading, lines: req.lines?.length ? req.lines : undefined, rows: req.rows?.length ? req.rows.slice(0, 1) : undefined, timedOut: refused.timedOut || undefined },
    opened_at: now, asked_at: mayAnswer ? 0 : now, last_at: now, last_side: req.answers.length ? "member" : "bot", last_member_at: req.answers.length ? now : 0,
    ai_state: mayAnswer ? "waiting" : question || aiOff ? "off" : "",
  });
  await saveState(ctx, guild, { next_number: number + 1, burst: [...recent, now] });
  await core.cooldown(guild, req.user.id, "open", COOLDOWN_MS);
  const t = (await getTicket(ctx, guild, number))!;
  const files = await keepFiles(ctx, core, req.files);
  if (files.kept.length || files.tooBig.length) await save(ctx, t, { extra: { ...t.extra, files: files.kept.length ? files.kept.map(file => file.name) : undefined, tooBig: files.tooBig.length ? files.tooBig : undefined } });
  await finishOpen(ctx, core, t, s, files.kept, pinged);

  if (question && !aiOff) await core.queue.add(guild, "triage", [{ n: number, text: question, answer: mayAnswer }], "other");
  await setCheck(ctx, core, t, s);
  await core.problem(guild, "burst", null);
  await core.problem(guild, "open", null);
  await core.emit("tickets:opened", { guild, ticket: info(t) });
  // The ticket is open whether or not this answer gets through.
  if (req.answer) await tell(ctx, fill(TEXT.opened, { channel: channelMention(t.channel_id) })).catch(() => undefined);
  return { opened: { number, channel: t.channel_id } };
}

/**
 * What a new ticket still shows, each part once (what is done is marked, so a timer doesn't do it again): its welcome
 * card, the staff told, and the staff warned when members can't write in the threads there. A busy Discord isn't
 * thrown (see openTicket): the `staffcard` timer does the rest in a minute. `files` and `pinged` are known only on the
 * first run: files can't wait for a timer (the welcome card then lists them for the member to post), and `pinged` is
 * worked out again from the ticket.
 */
export async function finishOpen(ctx: Ctx, core: TicketsCore, t: Ticket, s: TicketSettings, files: BotFile[] = [], pinged?: { ids: string[]; owner: boolean }): Promise<void> {
  const once = async (mark: "told" | "warned", run: () => Promise<void>) => {
    if (!t.extra[mark]) await run().then(() => save(ctx, t, { extra: { ...t.extra, [mark]: true } }));
  };
  try {
    if (!t.message_id) await save(ctx, t, { message_id: (await sendWelcome(ctx, core, t, s, files)) ?? "" });
    await once("told", async () => tellStaff(ctx, core, t, s, pinged ?? (await pingedNow(ctx, t))));
    await once("warned", () => checkThreads(ctx, core, t));
  } catch (error) {
    if (!isBusy(error)) throw error;
    await core.timers.set({ guild: t.guild_id, kind: "staffcard", key: String(t.number), when: 60_000 });
  }
}

/** The welcome card with its files. If Discord refuses the files, the card goes again without them, and they are listed for the member to post. Its id, or null. A busy Discord throws, the files given up (they last one event). */
async function sendWelcome(ctx: Ctx, core: TicketsCore, t: Ticket, s: TicketSettings, files: BotFile[]): Promise<string | null> {
  const welcome = welcomeCard(t, s);
  const listed = () => save(ctx, t, { extra: { ...t.extra, files: undefined, tooBig: [...(t.extra.tooBig ?? []), ...files.map(file => file.name)] } });
  const id = await sendIn(ctx, core, t, files.length ? { ...welcome, files } : welcome).catch(async error => { if (files.length && isBusy(error)) await listed(); throw error; });
  if (id || !files.length || t.status !== "open") return id;
  await listed();
  return sendIn(ctx, core, t, welcomeCard(t, s));
}

/** Who a ticket's pinged are, for the ping that comes later: the ticket's list, and whether it is only the owner. */
async function pingedNow(ctx: Ctx, t: Ticket): Promise<{ ids: string[]; owner: boolean }> {
  const owner = (await ctx.discord.getServer(t.guild_id)).owner;
  return { ids: t.pinged, owner: t.pinged.length === 1 && t.pinged[0] === owner && !(await pingList(ctx, t.guild_id, t.type)).length };
}

/**
 * The staff card through core.post, pinging the pinged (or the owner, with Ping me), unless the AI answers first.
 * With no staff channel, or one that refuses, the pinged are in the ticket and pinged there. A busy Discord throws.
 */
async function tellStaff(ctx: Ctx, core: TicketsCore, t: Ticket, s: TicketSettings, pinged: { ids: string[]; owner: boolean }): Promise<void> {
  const held = (t.ai_state === "waiting" || t.ai_state === "answering") && !t.asked_at, quiet = held || !!t.extra.pingSent;
  const role = await rolePing(ctx, t.guild_id, s);
  if (s.logChannel) {
    const aiOff = (await getState(ctx, t.guild_id)).ai_off_day === aiHour();
    const pings = quiet ? [] : [`🔔 ${mentions(pinged.ids, role)}`, pinged.owner ? fill(TEXT.ownerPinged, { type: t.type_name }) : ""];
    const posted = await core.post({ guild: t.guild_id, channel: s.logChannel, purpose: "staff" }, staffCard(t, s, { aiOff, pings, pingMe: pinged.owner && !held }));
    if (posted.ok) return void (await save(ctx, t, { staff_message_id: posted.id, staff_channel_id: s.logChannel }));
    // Discord was busy, not refusing: the card is posted again in a minute, as it would have been now.
    if (posted.problem === "busy") throw new Error(posted.text);
    // A staff channel that stopped working: the no-staff-channel way, so nobody misses it. Those it adds are the ones named.
    const added: string[] = [];
    for (const user of pinged.ids.slice(0, 9)) {
      if (t.joined.includes(user)) continue;
      try {
        await addToTicket(ctx, t, user, true);
        added.push(user);
      } catch (error) {
        if (isBusy(error)) throw error;
        core.log(`ticket #${t.number}: couldn't add ${user}: ${errorText(error)}`);
      }
    }
    await save(ctx, t, { joined: [...t.joined, ...added] });
  }
  // Inside the ticket, only people who are in it are named (a mention adds someone to a private thread), and no role in a thread.
  if (!quiet) await sendIn(ctx, core, t, fill(TEXT.waiting, { people: mentions(pinged.ids.filter(id => isIn(t, id)), t.kind === "thread" ? "" : role) || TEXT.staffWord }));
}

/** The `staffcard` timer: what a new ticket still shows, after a busy Discord. */
export async function staffCardTimer(timer: Timer, ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, timer.guild, Number(timer.key));
  if (t?.status === "open") await finishOpen(ctx, core, t, await core.settings(t.guild_id));
}

/** A thread made where no panel is (another module's button): the staff are told when members can't write in threads there. */
async function checkThreads(ctx: Ctx, core: TicketsCore, t: Ticket): Promise<void> {
  if (t.kind !== "thread" || (await listPanels(ctx, t.guild_id)).some(panel => panel.channel_id === t.parent_id)) return;
  const channel = await ctx.discord.getChannel(t.parent_id).catch(orNull);
  if (!channel?.overwrites.some(found => "role" in found && found.role === t.guild_id && found.deny.includes("threads"))) return;
  await notify(ctx, core, t, here => fill(TEXT.cantWrite, { people: here.people, user: userMention(t.opener_id), channel: channelMention(t.parent_id) }));
}

/** A form's answers, by its questions: text and choices, picks, ticks, and files (by name). */
function formAnswers(type: TicketType, event: InteractionEvent): { answers: Answer[]; files: Attachment[] } {
  const answers: Answer[] = [], files: Attachment[] = [];
  for (const question of type.questions ?? []) {
    const given = question.type === "file" ? event.files?.[question.id] ?? [] : [];
    files.push(...given);
    const value = question.type === "file" ? given.map(file => file.name).join(", ")
      : question.type === "checkbox" ? (event.checked?.[question.id] ? "✅" : "")
        : event.fields?.[question.id] ?? (event.selected?.[question.id] ?? []).join(", ");
    if (value.trim()) answers.push({ label: question.label, value: fitText(value.trim(), 1000) });
  }
  return { answers, files };
}

/** A click on `tickets:open:<type>` (or the select `tickets:open`), with its form's answers or without. */
export async function openClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, typeId: string): Promise<void> {
  const guild = event.guild!, user = { id: event.user.id, name: event.user.name }, type = typeOf(typeId);
  if (type && !event.modal) {
    // No form came with it (a select, the help desk's button): the help desk's hand-off, else the form first.
    const handoff = await core.module("helpdesk")?.handoffFor(guild, user.id);
    if (handoff) return openHandoff(ctx, core, guild, user, type, handoff, event.channel);
    if (type.questions?.length) return void (await ctx.reply(fillInCard(type)));
  }
  const { answers, files } = type ? formAnswers(type, event) : { answers: [], files: [] };
  await openTicket(ctx, core, { guild, user, type: typeId, channel: event.channel, answers, form: !!event.modal, files, answer: true });
  // A stored panel drawn with an older layout (types or words changed in a release) is drawn again.
  const stored = (await listPanels(ctx, guild)).find(found => found.message_id === event.message?.id);
  const panel = PANELS.find(found => found.id === stored?.panel_id);
  if (stored && panel && stored.version !== panelVersion(panel)) {
    await ctx.discord.edit(stored.message_id, panelMessage(panel), stored.channel_id).catch(() => undefined);
    await savePanel(ctx, guild, { ...stored, version: panelVersion(panel) });
  }
}

/** The help desk's Open a ticket: its question and answer open the ticket, or go into the one they have open. */
async function openHandoff(ctx: Ctx, core: TicketsCore, guild: string, user: { id: string; name: string }, type: TicketType, handoff: { question: string; answer: string; link: string }, channel: string): Promise<void> {
  const answers = [{ label: TEXT.handoffQuestion, value: fitText(handoff.question, 1000) }, { label: TEXT.handoffAnswer, value: fitText(handoff.answer, 1000) }];
  const lines = handoff.link ? [handoff.link] : [];
  const there = (await openOf(ctx, guild, user.id, type.id)).at(-1);
  if (!there) return void (await openTicket(ctx, core, { guild, user, type: type.id, channel, answers, heading: TEXT.handoffHeading, lines, question: handoff.question, answer: true }));
  await sendIn(ctx, core, there, card({ text: answerBlocks({ answers, extra: { heading: TEXT.handoffHeading, lines } }, 1000) }));
  await tell(ctx, fill(TEXT.addedToOpen, { type: type.name, where: channelMention(there.channel_id) }));
}

/** `/ticket open`: the newest panel's buttons, privately. */
export async function openCommand(event: CommandEvent, ctx: Ctx): Promise<void> {
  const stored = event.guild ? (await listPanels(ctx, event.guild))[0] : undefined;
  const panel = stored && (PANELS.find(found => found.id === stored.panel_id) ?? PANELS[0]);
  if (!panel) return tell(ctx, TEXT.notSetUp);
  await ctx.reply(card({ title: TEXT.openTitle, text: TEXT.openText, rows: panelRows(panel), ephemeral: true }));
}
