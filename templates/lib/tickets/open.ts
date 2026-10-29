// Opening a ticket, from every way in: a panel button (after its form), the panel's select, the same button on another
// module's message, the help desk's hand-off, `/ticket open`, and `tickets:open` on the bus. The checks (cheapest
// first), then a private thread or channel, the welcome card, the staff card and its pings, the triage, the check
// timer, and `tickets:opened`. A ticket that can't open says why, honestly, and staff are told how to fix it.
import type { Attachment, BotFile, CommandEvent, Ctx, GuildMember, InteractionEvent, Row } from "camel-bots";
import { card, channelMention, errorText, fitText, hasAnyRole, joinList, privately, timestamp, userMention, type Answers } from "../core/index.ts";
import { BURST, BURST_MS, COOLDOWN_MS, NAME_FORMAT, PANELS, TEXT, type TicketType } from "./config.ts";
import type { TicketSettings, TicketsCore } from "./settings.ts";
import { getState, getTicket, info, insertTicket, listPanels, openOf, saveState, savePanel, updateTicket, type Answer, type State, type Ticket } from "./store.ts";
import { aiOffToday, answerBlocks, fill, fillInCard, mentions, noPings, panelMessage, panelRows, panelVersion, sendIn, staffCard, typeOf, welcomeCard } from "./cards.ts";
import { addToTicket, handlersOf, pingedFor, rolePing, stillStaff } from "./staff.ts";
import { burstOn, hasFaq } from "./ai.ts";
import { setCheck } from "./timers.ts";

export interface OpenRequest {
  guild: string;
  user: { id: string; name: string };
  type: string;
  /** Where it was asked from: the click's channel, or the module's `channel`. */
  channel: string | null;
  answers: Answer[];
  /** It came from a form (its answers are shown back when it's refused). */
  form?: boolean;
  /** The files a form's file fields brought. */
  files?: Attachment[];
  /** Another module's (tickets:open): its id, key, heading, lines and row. */
  from?: string; ref?: string; heading?: string; lines?: string[]; rows?: Row[];
  /** The first text for the triage when it isn't the answers (the help desk's question): no AI first answer then. */
  question?: string;
  /** Answer the event; false: the emitting module answers it. */
  answer: boolean;
}
type Result = Answers["tickets:open"];

/** A thread goes in the panel channel that offers its type; a type on no panel, where its button was pressed. */
async function parentFor(ctx: Ctx, guild: string, type: string, asked: string | null): Promise<string | null> {
  const panels = await listPanels(ctx, guild);
  const offering = panels.filter(panel => PANELS.find(found => found.id === panel.panel_id)?.types.includes(type));
  return offering.find(panel => panel.channel_id === asked)?.channel_id ?? offering[0]?.channel_id ?? asked ?? panels[0]?.channel_id ?? null;
}

/** A refusal's member words and the Tickets page's fix, from what Discord said. */
function refusal(error: unknown, kind: string, parent: string): { member: string; fix: string } {
  const said = errorText(error), where = channelMention(parent);
  if (/maximum|too many|limit|30013|30005/i.test(said)) return { member: TEXT.tooMany, fix: TEXT.fixFull };
  const member = fill(TEXT.noPermission, { channel: where });
  if (/forum|announcement|text channel|not a text/i.test(said)) return { member, fix: TEXT.fixNotText };
  if (kind === "channel") return { member, fix: TEXT.fixChannels };
  const permission = /Missing Permissions:\s*([A-Za-z ]+)/i.exec(said)?.[1]?.trim() || "Create Private Threads and Send Messages in Threads";
  return { member, fix: fill(TEXT.fixPermission, { permission, channel: where }) };
}

/** A ticket channel in the category, or its overflow ("Tickets 2", then 3) when Discord's 50 are full. */
async function makeChannel(ctx: Ctx, core: TicketsCore, guild: string, s: TicketSettings, state: State, options: Parameters<Ctx["discord"]["createChannel"]>[0]): Promise<{ id: string; parent: string }> {
  const category = state.overflow.at(-1) ?? s.category ?? undefined;
  try {
    return { id: (await ctx.discord.createChannel({ ...options, ...(category ? { category } : {}) })).id, parent: category ?? "" };
  } catch (error) {
    if (!s.category || state.overflow.length >= 2 || !/category|30013/i.test(errorText(error))) throw error;
    const name = (await ctx.discord.getChannel(s.category)).name;
    const made = (await ctx.discord.createChannel({ name: `${name} ${state.overflow.length + 2}`, type: "category", private: false })).id;
    state.overflow.push(made);
    await saveState(ctx, guild, { overflow: state.overflow });
    await core.problem(guild, "overflow", fill(TEXT.overflow, { category: channelMention(s.category), overflow: channelMention(made) }));
    return { id: (await ctx.discord.createChannel({ ...options, category: made })).id, parent: made };
  }
}

/** Files a form's file fields brought: kept on the welcome card (big ones are listed for the member to post). */
async function keepFiles(ctx: Ctx, files: readonly Attachment[] = []): Promise<{ kept: BotFile[]; tooBig: string[] }> {
  const kept: BotFile[] = [], tooBig: string[] = [];
  for (const file of files.slice(0, 10)) {
    const fetched = file.size <= 8 * 1024 * 1024 ? (await ctx.fetch(file.url).catch(() => null))?.file : undefined;
    if (fetched) kept.push({ ...fetched, name: file.name });
    else tooBig.push(file.name);
  }
  return { kept, tooBig };
}

/** Open a ticket: every check, the place, both cards and the pings. What another module's `tickets:open` answers. */
export async function openTicket(ctx: Ctx, core: TicketsCore, req: OpenRequest): Promise<Result> {
  const guild = req.guild, now = Date.now();
  const refuse = async (text: string, showBack = false): Promise<Result> => {
    const back = showBack && req.form && req.answers.length ? `\n\n${TEXT.copyBack}\n${req.answers.map(found => `> ${noPings(found.value).replace(/\n/g, "\n> ")}`).join("\n")}` : "";
    if (req.answer) await ctx.reply(privately(text + back));
    return { refused: text };
  };
  const type = typeOf(req.type);
  if (!type) return refuse(TEXT.typeGone);
  const s = await core.settings(guild);
  const open = await openOf(ctx, guild, req.user.id, type.id);
  if (open.length >= s.maxOpen) return refuse(fill(TEXT.hasOpen, { type: type.name, where: joinList(open.map(found => channelMention(found.channel_id)), "or") }), true);
  const state = await getState(ctx, guild);
  const recent = state.burst.filter(at => at > now - BURST_MS);
  if (recent.length >= BURST) {
    await core.problem(guild, "burst", TEXT.burstProblem);
    return refuse(TEXT.burst);
  }
  const raid = await core.raid.get(guild);
  let member: GuildMember | null = null;
  if (s.blockedRole || raid || req.from || type.rolesNeeded?.length) {
    member = await core.member(guild, req.user.id);
    if (!member) return refuse(fill(TEXT.notMember, { server: (await ctx.discord.getServer(guild)).name }));
    if (s.blockedRole && member.roles.includes(s.blockedRole)) return refuse(TEXT.blocked);
    if (type.rolesNeeded?.length && !hasAnyRole(member.roles, type.rolesNeeded)) return refuse(fill(TEXT.needsRole, { type: type.name }));
    if (raid && member.joinedAt > raid.since) return refuse(TEXT.raid);
  }
  // Last, because it starts the wait.
  const wait = await core.cooldown(guild, req.user.id, "open", COOLDOWN_MS);
  if (wait) return refuse(fill(TEXT.cooldown, { when: timestamp(now + wait) }), true);

  const number = state.next_number;
  const pinged = await pingedFor(ctx, guild, type.id, !!s.logChannel);
  // With no staff channel, the pinged are let in at once and pinged there (each still staff for this type).
  const addNow = s.logChannel ? [] : await stillStaff(ctx, core, guild, pinged.ids, type.id);
  const name = fill(NAME_FORMAT, { type: type.id, number, user: req.user.name }).slice(0, 100);
  const parent = s.where === "thread" ? await parentFor(ctx, guild, type.id, req.channel) : s.category ?? "";
  if (s.where === "thread" && !parent) return refuse(TEXT.notSetUp);
  let place: { id: string; parent: string };
  try {
    if (s.where === "thread") {
      place = { id: (await ctx.discord.createThread(parent!, { name, private: true, autoArchive: 10080, members: [req.user.id, ...addNow].slice(0, 10) })).id, parent: parent! };
    } else {
      const members = [req.user.id, ...addNow];
      place = await makeChannel(ctx, core, guild, s, state, {
        name, topic: fill(TEXT.channelTopic, { type: type.name, name: req.user.name }), members: members.slice(0, 24),
        roles: handlersOf(s, type.id).slice(0, Math.max(0, 24 - members.length)), permissions: [{ user: req.user.id, allow: ["attach", "embed", "history"] }],
      });
    }
  } catch (error) {
    // The one thing staff can't find out by themselves: the member is asked to pass it on, and the page says the fix.
    const said = refusal(error, s.where, parent || req.channel || "");
    core.log(`couldn't open ${name}: ${errorText(error)}`);
    await core.problem(guild, "open", said.fix);
    if (s.logChannel) {
      const alert = fill(TEXT.failAlert, { user: userMention(req.user.id), type: type.name, fix: said.fix });
      await core.post({ guild, channel: s.logChannel, purpose: "staff" }, `${alert} ${mentions(pinged.ids)}`);
    }
    return refuse(said.member);
  }

  // Stored first (Discord's actions aren't undone), then shown.
  const files = await keepFiles(ctx, req.files);
  const question = req.question ?? req.answers.map(found => `${found.label}: ${found.value}`).join("\n");
  const aiOff = aiOffToday(state.ai_off_day) || s.ai === "off";
  const mayAnswer = !!question && !aiOff && type.ai !== false && s.ai === "answer" && !req.from && !req.question
    && recent.length + 1 < BURST && (await hasFaq(ctx, core, guild, s));
  await insertTicket(ctx, guild, number, {
    type: type.id, type_name: type.name, opener_id: req.user.id, opener_name: req.user.name, kind: s.where, channel_id: place.id, parent_id: place.parent,
    status: "open", answers: req.answers, members: [req.user.id], joined: addNow, pinged: pinged.ids, from_module: req.from ?? "", ref: req.ref ?? "",
    extra: {
      ...(req.heading ? { heading: req.heading } : {}), ...(req.lines?.length ? { lines: req.lines } : {}), ...(req.rows?.length ? { rows: req.rows.slice(0, 1) } : {}),
      ...(files.kept.length ? { files: files.kept.map(file => file.name) } : {}), ...(files.tooBig.length ? { tooBig: files.tooBig } : {}),
      ...(member?.timedOutUntil && member.timedOutUntil > now ? { timedOut: true } : {}),
    },
    opened_at: now, asked_at: mayAnswer ? 0 : now, last_at: now, last_side: req.answers.length ? "member" : "bot", last_member_at: req.answers.length ? now : 0,
    ai_state: mayAnswer ? "waiting" : question || aiOff ? "off" : "", priority: 1,
  });
  await saveState(ctx, guild, { next_number: number + 1, burst: [...recent, now] });
  const t = (await getTicket(ctx, guild, number))!;
  const welcome = welcomeCard(t, s);
  t.message_id = (await sendIn(ctx, core, guild, t, files.kept.length ? { ...welcome, files: files.kept } : welcome)) ?? "";
  await updateTicket(ctx, guild, number, { message_id: t.message_id });
  await tellStaff(ctx, core, guild, t, s, pinged, mayAnswer, !aiOffToday(state.ai_off_day));
  if (s.where === "thread" && parent && !(await listPanels(ctx, guild)).some(panel => panel.channel_id === parent)) await checkThreads(ctx, core, guild, t, parent);

  if (question && !aiOff) await core.queue.add(guild, "triage", [{ n: number, text: question, answer: mayAnswer }], "other");
  await setCheck(ctx, core, guild, t, s);
  await core.problem(guild, "burst", null);
  await core.problem(guild, "open", null);
  await core.emit("tickets:opened", { guild, ticket: info(t) });
  if (req.answer) await ctx.reply(privately(fill(TEXT.opened, { channel: channelMention(t.channel_id) })));
  return { opened: { number, channel: t.channel_id } };
}

/**
 * The staff card through core.post, pinging the pinged (or the owner, with Ping me), unless the AI answers first;
 * with no staff channel, or one that refuses, the pinged are in the ticket and pinged there.
 */
async function tellStaff(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, s: TicketSettings, pinged: { ids: string[]; owner: boolean }, held: boolean, aiOn: boolean): Promise<void> {
  const people = mentions(pinged.ids, await rolePing(ctx, guild, s));
  if (s.logChannel) {
    const pings = held ? [] : [`🔔 ${people}`, pinged.owner ? fill(TEXT.ownerPinged, { type: t.type_name }) : ""];
    const posted = await core.post({ guild, channel: s.logChannel, purpose: "staff" }, staffCard(t, s, { aiOff: !aiOn, pings, pingMe: pinged.owner && !held }));
    if (posted.ok) {
      Object.assign(t, { staff_message_id: posted.id, staff_channel_id: s.logChannel });
      await updateTicket(ctx, guild, t.number, { staff_message_id: posted.id, staff_channel_id: s.logChannel });
      return;
    }
    // A staff channel that stopped working: the ticket goes the no-staff-channel way, so nobody misses it.
    const joined = await stillStaff(ctx, core, guild, pinged.ids, t.type);
    for (const user of joined) await addToTicket(ctx, t, user, true).catch(error => core.log(`ticket #${t.number}: couldn't add ${user}: ${errorText(error)}`));
    t.joined = [...new Set([...t.joined, ...joined])];
    await updateTicket(ctx, guild, t.number, { joined: t.joined });
  }
  if (!held) await sendIn(ctx, core, guild, t, fill(TEXT.waiting, { people }));
}

/** A thread made where no panel is (another module's button): members who can't write in threads there are said. */
async function checkThreads(ctx: Ctx, core: TicketsCore, guild: string, t: Ticket, parent: string): Promise<void> {
  const channel = await ctx.discord.getChannel(parent).catch(() => null);
  if (!channel?.overwrites.some(found => "role" in found && found.role === guild && found.deny.includes("threads"))) return;
  await sendIn(ctx, core, guild, t, fill(TEXT.cantWrite, { people: mentions(t.pinged), user: userMention(t.opener_id), channel: channelMention(parent) }));
}

/** A form's answers, by its questions: text and choices, picks, and files' names. */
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
  const guild = event.guild!, user = { id: event.user.id, name: event.user.name };
  const type = typeOf(typeId);
  if (type && !event.modal) {
    // A button with no form of its own: the help desk's hand-off, else the form (a select opens none).
    const handoff = await core.module("helpdesk")?.handoffFor(guild, user.id);
    if (handoff) return openHandoff(ctx, core, guild, user, type, handoff, event.channel);
    if (type.questions?.length) return void (await ctx.reply(fillInCard(type)));
  }
  const { answers, files } = type ? formAnswers(type, event) : { answers: [], files: [] };
  await openTicket(ctx, core, { guild, user, type: typeId, channel: event.channel, answers, form: !!event.modal, files, answer: true });
  if (event.message) await refreshPanel(ctx, guild, event.message.id);
}

/** A stored panel drawn with an older layout (types or words changed in a release) is drawn again. */
async function refreshPanel(ctx: Ctx, guild: string, message: string): Promise<void> {
  const stored = (await listPanels(ctx, guild)).find(found => found.message_id === message);
  const panel = PANELS.find(found => found.id === stored?.panel_id);
  if (!stored || !panel || stored.version === panelVersion(panel)) return;
  await ctx.discord.edit(message, panelMessage(panel), stored.channel_id).catch(() => undefined);
  await savePanel(ctx, guild, { ...stored, version: panelVersion(panel), posted_by: "" });
}

/** The help desk's Open a ticket: its question and answer open the ticket, or go into the one they have open. */
async function openHandoff(ctx: Ctx, core: TicketsCore, guild: string, user: { id: string; name: string }, type: TicketType, handoff: { question: string; answer: string; link: string }, channel: string): Promise<void> {
  const answers = [{ label: TEXT.handoffQuestion, value: fitText(handoff.question, 1000) }, { label: TEXT.handoffAnswer, value: fitText(handoff.answer, 1000) }];
  const lines = handoff.link ? [handoff.link] : [];
  const open = await openOf(ctx, guild, user.id, type.id);
  const there = open[open.length - 1];
  if (there) {
    await sendIn(ctx, core, guild, there, card({ text: answerBlocks({ answers, extra: { heading: TEXT.handoffHeading, lines } }, 1000) }));
    return void (await ctx.reply(privately(fill(TEXT.addedToOpen, { type: type.name, where: channelMention(there.channel_id) }))));
  }
  await openTicket(ctx, core, { guild, user, type: type.id, channel, answers, heading: TEXT.handoffHeading, lines, question: handoff.question, answer: true });
}

/** `/ticket open`: the newest panel's buttons, privately. */
export async function openCommand(event: CommandEvent, ctx: Ctx): Promise<void> {
  const stored = event.guild ? (await listPanels(ctx, event.guild))[0] : undefined;
  const panel = PANELS.find(found => found.id === stored?.panel_id) ?? (stored ? PANELS[0] : undefined);
  if (!panel) return void (await ctx.reply(privately(TEXT.notSetUp)));
  await ctx.reply(card({ title: TEXT.openTitle, text: TEXT.openText, rows: panelRows(panel), ephemeral: true }));
}
