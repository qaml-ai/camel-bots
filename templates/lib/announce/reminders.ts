// Members' reminders (events.md §5.3). `remind when what` reads the time in their own zone (else the server's), asks
// ctx.decide only whether an hour without am or pm is morning or evening, and asks ctx.ai only for what code can't read.
// It checks the channel first: where the bot can't post later it uses the reminders channel or says no, so nothing is
// saved that can't arrive. A reminder that can't be posted tries the reminders channel, then a DM (with DMS), then is
// undelivered, and its owner is told once.
import type { CommandEvent, Ctx, InteractionEvent, Message, Row } from "camel-bots";
import { COLORS, channelMention, fitText, idParts, isBusy, nextRepeat, pageOf, pager, parseWhen, plural, privately, timestamp, userMention, zonedParts, zonedTime, type Repeat, type Timer, type When, type WhenError } from "../core/index.ts";
import { AI_TIMES, DEFAULT_TIME, DMS, LATE, LIMITS, TEXT } from "./config.ts";
import type { AnnounceCore } from "./settings.ts";
import { countRows, deleteRow, getPerson, getRow, insertRow, patch, ruleOf, setPerson, type ReminderRow } from "./store.ts";
import { checkChannel, checkLine, passes } from "./channels.ts";
import { postTo } from "./deliver.ts";
import { button, describeRule, named, otherHalf, panel, row, say, show, zoneName, zoneSelect } from "./views.ts";

const DAY = 86_400_000;
type Shown = { ambiguous?: boolean; askZone?: boolean; ai?: boolean; elsewhere?: boolean; notice?: string };

/** Turning reminders off ends pending repeats; existing one-offs still arrive. */
export async function endRepeatingReminders(ctx: Ctx, guild: string): Promise<void> {
  await ctx.sql.exec("update announce_reminders set state = 'done', rule = null, done_at = ? where guild_id = ? and rule is not null and state = 'pending'", Date.now(), guild);
}

export async function remindCommand(event: CommandEvent, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  const answer = (text: string) => ctx.reply(privately(text));
  const settings = await core.settings(guild);
  if (!settings.reminders) return void (await answer(TEXT.remindersOff));
  if (await core.cooldown(guild, user, "remind", 5_000)) return void (await answer(TEXT.wait));
  if ((await countRows(ctx, "select count(*) as n from announce_reminders where guild_id = ? and user_id = ? and state = 'pending'", guild, user)) >= LIMITS.memberReminders) return void (await answer(named(core, TEXT.tooManyMine)));
  if ((await countRows(ctx, "select count(*) as n from announce_reminders where guild_id = ? and state = 'pending'", guild)) >= LIMITS.serverReminders) return void (await answer(TEXT.tooManyServer));
  const typed = String(event.options.when ?? "").trim(), what = fitText(String(event.options.what ?? "").trim(), 500);
  const own = (await getPerson(ctx, guild, user))?.zone ?? null;
  const zone = own ?? (await core.timezone(guild));
  let read: When | WhenError = parseWhen(typed, Date.now(), zone, { time: DEFAULT_TIME });
  let ai = false;
  if ("error" in read && read.error === "unknown" && AI_TIMES && typed.length <= 100) {
    const guessed = await aiTime(ctx, typed, zone);
    if (guessed) [read, ai] = [guessed, true];
  }
  if ("error" in read) {
    const words: Record<string, string> = { unknown: TEXT.unclearRemind, month: TEXT.month, far: TEXT.farRemind, often: TEXT.oftenRemind };
    return void (await answer(read.error === "past" && read.suggest ? say(TEXT.pastType, { when: timestamp(read.suggest, "F") }) : words[read.error] ?? read.text));
  }
  if (read.ambiguous) read = await settleHalf(ctx, typed, what, zone, read);
  // Where it can arrive: here, else the reminders channel, else nowhere (a DM needs DMS).
  const dm = DMS && event.options.privately === true;
  let channel = event.channel;
  if (!dm) {
    const check = await checkChannel(ctx, core, guild, channel);
    if (check === "busy") return void (await answer(checkLine(check, channel, TEXT.checkLater)));
    if (!passes(check)) {
      const fallback = settings.reminderChannel;
      if (!fallback || fallback === channel) return void (await answer(TEXT.cantRemindHere));
      const other = await checkChannel(ctx, core, guild, fallback);
      if (other === "busy") return void (await answer(checkLine(other, fallback, TEXT.checkLater)));
      if (!passes(other)) return void (await answer(TEXT.cantRemindHere));
      channel = fallback;
    }
  }
  const id = await insertRow(ctx, "announce_reminders", guild, {
    user_id: user, channel_id: channel, text: what, rule: read.repeat ? JSON.stringify(read.repeat) : null, zone: read.zone, due_at: read.at, state: "pending", dm: dm ? 1 : 0, created_at: Date.now(),
  });
  await setReminderTimer(core, guild, id, read.at);
  // A clock time read in the server's zone for someone without their own (it reads differently in another zone, unlike
  // "in 2 hours"): they can say it's wrong.
  const other = parseWhen(typed, Date.now(), zone === "UTC" ? "Asia/Tokyo" : "UTC", { time: DEFAULT_TIME });
  const askZone = !own && !ai && read.zone === zone && ("error" in other || other.at !== read.at);
  const reminder = (await getRow<ReminderRow>(ctx, "announce_reminders", guild, id))!;
  await ctx.reply(confirmation(reminder, { ambiguous: read.ambiguous === "ampm", askZone, ai, elsewhere: channel !== event.channel, notice: await undeliveredNotice(ctx, guild, user) }));
}

/** The private answer to `remind`, and what its buttons edit it to. */
function confirmation(reminder: ReminderRow, shown: Shown): Message {
  const rule = ruleOf(reminder);
  const when = `${timestamp(reminder.due_at, "F")}${reminder.dm || shown.elsewhere ? "" : ` (${timestamp(reminder.due_at, "R")})`}`;
  const values = { when, rule: rule ? describeRule(rule) : "", channel: channelMention(reminder.channel_id) };
  const lines = [
    shown.notice ?? "",
    say(reminder.dm ? TEXT.remindDm : shown.elsewhere ? TEXT.remindElsewhere : rule ? TEXT.remindRepeat : TEXT.remindSet, rule ? { ...values, when: timestamp(reminder.due_at, "F") } : values),
    shown.askZone ? say(reminder.zone === "UTC" ? TEXT.remindUtc : TEXT.remindZone, { zone: zoneName(reminder.zone), clock: timestamp(reminder.due_at, "t") }) : "",
    shown.ai ? TEXT.readWithAi : "",
  ].filter(Boolean);
  const id = `announce:r:${reminder.id}`;
  const rows: Row[] = [
    ...(shown.askZone ? [zoneSelect(`${id}:zone`)] : []),
    row(shown.ambiguous && button(`${id}:flip`, say(TEXT.makeIt, { time: otherHalf(reminder.due_at, reminder.zone) })), button(`${id}:undo`, TEXT.undo)),
  ];
  return { content: lines.join("\n"), components: rows, ephemeral: true };
}

/** "at 7": 7 AM or 7 PM? ctx.decide, taken at 0.75 or more; else (or when it fails) the sooner. */
async function settleHalf(ctx: Ctx, typed: string, what: string, zone: string, sooner: When): Promise<When> {
  const [am, pm] = (["am", "pm"] as const).map(half => parseWhen(typed, Date.now(), zone, { ampm: half, time: DEFAULT_TIME }));
  if ("error" in am! || "error" in pm!) return sooner;
  const said = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long", hour: "numeric", minute: "2-digit" }).format(at);
  try {
    const { answers } = await ctx.decide({
      state: { what, when: typed, now: said(Date.now()) },
      questions: { half: { type: "choice", instructions: "Which time the person most likely means for this reminder.", criteria: { am: said(am.at), pm: said(pm.at) } } },
    });
    if (answers.half.confidence >= 0.75) return answers.half.choice === "am" ? am : pm;
  } catch (error) {
    if (isBusy(error)) throw error;
    // The AI budget, or the time: the sooner, and Make it … fixes it.
  }
  return sooner;
}

/** A time code can't read (another language, a phrase), read by ctx.ai and checked: ahead, within a year, a real repeat. */
async function aiTime(ctx: Ctx, typed: string, zone: string): Promise<When | null> {
  const now = new Intl.DateTimeFormat("en-CA", { timeZone: zone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(Date.now());
  try {
    const { json } = await ctx.ai({
      json: true,
      prompt: `It is ${now} in ${zone}. Someone set a reminder for: "${typed}". Answer with JSON only: {"local": "YYYY-MM-DDTHH:MM" (their local time, the first time it goes off) or null if it isn't a time, "repeat": null or "daily", "weekdays", "weekly", "monthly" or "hours", "days": [weekdays 0-6, Sunday 0, for weekly], "every": hours for "hours", else 1}`,
    });
    const answer = json as { local?: string | null; repeat?: string | null; days?: number[]; every?: number } | undefined;
    const found = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(answer?.local ?? "");
    if (!found) return null;
    const [year, month, day, hour, minute] = found.slice(1).map(Number) as [number, number, number, number, number];
    const at = zonedTime({ year, month, day, hour, minute }, zone);
    if (at <= Date.now() || at > Date.now() + 366 * DAY) return null;
    const time = `${found[4]}:${found[5]}`;
    const rules: Record<string, Repeat> = {
      daily: { kind: "daily", time }, weekdays: { kind: "weekdays", time }, monthly: { kind: "monthly", time, day },
      weekly: { kind: "weekly", time, days: (answer?.days ?? []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6) },
      hours: { kind: "hours", every: Math.max(1, Math.round(answer?.every ?? 0)), anchor: at },
    };
    const repeat = answer?.repeat ? rules[answer.repeat] : undefined;
    if (answer?.repeat && (!repeat || (repeat.kind === "weekly" && !repeat.days.length) || (repeat.kind === "hours" && !(answer.every! >= 1)))) return null;
    return { at, zone, ...(repeat ? { repeat } : {}) };
  } catch (error) {
    if (isBusy(error)) throw error;
    return null;
  }
}

const setReminderTimer = (core: AnnounceCore, guild: string, id: number, at: number, busy = 0) =>
  core.timers.set({ guild, kind: "remind", key: String(id), when: new Date(busy ? Date.now() + 60_000 : at), data: { at, busy } });

/** "⚠️ 1 reminder couldn't reach you …", once, at the top of their next remind or reminders. */
async function undeliveredNotice(ctx: Ctx, guild: string, user: string): Promise<string> {
  const lost = await ctx.sql.query<ReminderRow>("select * from announce_reminders where guild_id = ? and user_id = ? and state = 'undelivered' and told = 0 order by due_at desc", guild, user);
  if (!lost.length) return "";
  await ctx.sql.exec("update announce_reminders set told = 1 where guild_id = ? and user_id = ? and state = 'undelivered'", guild, user);
  return say(TEXT.undelivered, { count: plural(lost.length, "reminder"), text: fitText(lost[0]!.text, 60), when: timestamp(lost[0]!.due_at, "R"), channel: channelMention(lost[0]!.channel_id) });
}

/** The reminder as posted: a ping to its owner, their words (mentions of others written without pinging), and its buttons. */
function reminderMessage(reminder: ReminderRow, due: number): Message {
  const text = reminder.text.replace(/<@!?\d+>/g, "@member").replace(/<@&\d+>/g, "@role").replace(/@(everyone|here)/g, "@​$1");
  const late = Date.now() - due > LATE.note ? say(TEXT.lateNote, { due: timestamp(due, "R") }) : "";
  const id = `announce:r:${reminder.id}`;
  const buttons = reminder.rule
    ? [button(`${id}:s10`, TEXT.snooze10), button(`${id}:s60`, TEXT.snooze60), button(`${id}:stop`, TEXT.stopRepeating)]
    : [button(`${id}:s10`, TEXT.snooze10), button(`${id}:s60`, TEXT.snooze60), button(`${id}:tomorrow`, TEXT.tomorrow), button(`${id}:done`, TEXT.done, "success")];
  return { content: say(TEXT.reminder, { user: userMention(reminder.user_id), text: text.replace(/\n/g, "\n> "), set: timestamp(reminder.created_at, "R") }) + late, components: [row(...buttons)] };
}

/** A reminder coming due: a repeating one sets its next time first; then here, the reminders channel, a DM, or undelivered. */
export async function reminderTimer(ctx: Ctx, core: AnnounceCore, timer: Timer): Promise<void> {
  const { at, busy = 0 } = (timer.data ?? {}) as { at: number; busy?: number };
  const reminder = await getRow<ReminderRow>(ctx, "announce_reminders", timer.guild, parseInt(timer.key, 10));
  if (!reminder || reminder.state !== "pending" || reminder.due_at !== at) return;
  const settings = await core.settings(reminder.guild_id);
  const rule = ruleOf(reminder);
  if (rule && !settings.reminders) {
    await patch(ctx, "announce_reminders", reminder.guild_id, reminder.id, { state: "done", rule: null, done_at: Date.now() });
    return;
  }
  const message = reminderMessage(reminder, at);
  const places = [reminder.channel_id, settings.reminderChannel].filter((place, index, all): place is string => !!place && all.indexOf(place) === index);
  const done = async (id: string) => {
    const next = rule ? nextRepeat(rule, Math.max(Date.now(), at), reminder.zone) : null;
    await patch(ctx, "announce_reminders", reminder.guild_id, reminder.id, { message_id: id, ...(next ? { due_at: next } : { state: "fired", done_at: Date.now() }) });
    if (next) await setReminderTimer(core, reminder.guild_id, reminder.id, next);
  };
  try {
    if (reminder.dm) { const id = await dmTo(ctx, reminder.user_id, message); if (id) return done(id); }
    for (const channel of places) {
      const sent = await postTo(core, { guild: reminder.guild_id, channel, purpose: `reminders-${reminder.channel_id}` }, message);
      if (sent.ok) return done(sent.id);
      if (sent.problem === "busy") return void (await setReminderTimer(core, reminder.guild_id, reminder.id, at, busy + 1));
    }
    if (DMS && !reminder.dm) { const id = await dmTo(ctx, reminder.user_id, message); if (id) return done(id); }
  } catch (error) {
    if (!isBusy(error)) throw error;
    return void (await setReminderTimer(core, reminder.guild_id, reminder.id, at, busy + 1));
  }
  await patch(ctx, "announce_reminders", reminder.guild_id, reminder.id, { state: "undelivered", told: 0, rule: null, done_at: Date.now(), due_at: at });
}

async function dmTo(ctx: Ctx, user: string, message: Message): Promise<string | null> {
  try { return (await ctx.discord.dm(user, message)).id; }
  catch (error) { if (isBusy(error)) throw error; return null; }
}

/** The reminder's buttons (only its owner's), and the confirmation's Undo, Make it … and time zone. */
export async function reminderClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const guild = event.guild!;
  const [, idText, action] = idParts(event.customId);
  const reminder = await getRow<ReminderRow>(ctx, "announce_reminders", guild, Number(idText));
  if (!reminder) return void (await ctx.reply(privately(action === "undo" ? TEXT.undone : TEXT.reminderGone)));
  if (reminder.user_id !== event.user.id && (!(action === "stop" || action === "done" || action === "undo") || !(await core.isStaff(guild, event.user.id)))) return void (await ctx.reply(privately(TEXT.notYours)));
  if (!(await core.settings(guild)).reminders && !["stop", "done", "undo"].includes(action!)) return void (await ctx.reply(privately(TEXT.remindersOff)));
  const edit = (message: Message) => show(event, ctx, message);
  const again = (at: number, change: Record<string, string | number | null> = {}) =>
    patch(ctx, "announce_reminders", guild, reminder.id, { due_at: at, state: "pending", ...change }).then(() => setReminderTimer(core, guild, reminder.id, at));
  if (action === "undo") {
    await deleteRow(ctx, "announce_reminders", guild, reminder.id);
    await core.timers.cancel({ guild, kind: "remind", key: String(reminder.id) });
    return void (await edit({ content: TEXT.undone, components: [] }));
  }
  if (action === "flip" || action === "zone") {
    const zone = action === "zone" ? event.values?.[0] ?? reminder.zone : reminder.zone;
    if (action === "zone") await setPerson(ctx, guild, reminder.user_id, { zone });
    const moved = action === "flip" ? flipped(reminder) : rezoned(reminder, zone);
    await again(moved.at, { zone, rule: moved.rule ? JSON.stringify(moved.rule) : null });
    const fresh = (await getRow<ReminderRow>(ctx, "announce_reminders", guild, reminder.id))!;
    return void (await edit(confirmation(fresh, { ambiguous: action === "flip", elsewhere: fresh.channel_id !== event.channel })));
  }
  // The posted reminder's buttons: the message keeps its words, says what happened, and its buttons go.
  const words = (reminderMessage(reminder, Date.now()) as { content: string }).content;
  const note = (text: string) => edit({ content: `${words}\n${text}`, components: [] });
  const snooze = action === "s10" ? 600_000 : action === "s60" ? 3_600_000 : 0;
  if (snooze || action === "tomorrow") {
    let at = Date.now() + snooze;
    if (action === "tomorrow") for (at = reminder.due_at + DAY; at <= Date.now(); at += DAY);
    if (reminder.rule) {
      // A repeating one keeps its rhythm: the snooze is a one-off of its own.
      const id = await insertRow(ctx, "announce_reminders", guild, { user_id: reminder.user_id, channel_id: reminder.channel_id, text: reminder.text, zone: reminder.zone, due_at: at, state: "pending", dm: reminder.dm, created_at: reminder.created_at });
      await setReminderTimer(core, guild, id, at);
    } else await again(at, { message_id: null });
    return void (await note(say(TEXT.snoozed, { time: timestamp(at, "t") })));
  }
  if (action === "stop") {
    await patch(ctx, "announce_reminders", guild, reminder.id, { state: "done", rule: null, done_at: Date.now() });
    await core.timers.cancel({ guild, kind: "remind", key: String(reminder.id) });
    return void (await note(TEXT.stopped));
  }
  await patch(ctx, "announce_reminders", guild, reminder.id, { state: "done", done_at: Date.now() });
  await core.timers.cancel({ guild, kind: "remind", key: String(reminder.id) });
  await note(TEXT.doneNote);
}

/** Make it 7:00 AM (or PM): the other half of the day, the nearest one still ahead. */
function flipped(reminder: ReminderRow): { at: number; rule: Repeat | null } {
  const p = zonedParts(reminder.due_at, reminder.zone);
  const hour = (p.hour + 12) % 24;
  const rule = ruleOf(reminder);
  if (rule && rule.kind !== "hours") {
    const changed = { ...rule, time: `${String(hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}` };
    return { at: nextRepeat(changed, Date.now(), reminder.zone), rule: changed };
  }
  const times = [-1, 0, 1].map(plus => zonedTime({ year: p.year, month: p.month, day: p.day + plus, hour, minute: p.minute }, reminder.zone));
  return { at: times.find(at => at > Date.now()) ?? times[2]!, rule };
}

/** The same wall-clock time in another zone (the person picked theirs). */
function rezoned(reminder: ReminderRow, zone: string): { at: number; rule: Repeat | null } {
  const rule = ruleOf(reminder);
  if (rule && rule.kind !== "hours") return { at: nextRepeat(rule, Date.now(), zone), rule };
  const p = zonedParts(reminder.due_at, reminder.zone);
  const at = zonedTime(p, zone);
  return { at: at > Date.now() ? at : at + DAY, rule };
}

/** `reminders`: theirs, 10 a page, with delete, their time zone and Delete all. */
export async function remindersCard(ctx: Ctx, core: AnnounceCore, guild: string, user: string, here: string, page: number, confirmAll = false): Promise<Message> {
  const notice = await undeliveredNotice(ctx, guild, user);
  const total = await countRows(ctx, "select count(*) as n from announce_reminders where guild_id = ? and user_id = ? and state = 'pending'", guild, user);
  const at = Math.max(0, Math.min(page, Math.ceil(total / 10) - 1));
  const mine = await ctx.sql.query<ReminderRow>("select * from announce_reminders where guild_id = ? and user_id = ? and state = 'pending' order by due_at, id limit 10 offset ?", guild, user, at * 10);
  const zone = (await getPerson(ctx, guild, user))?.zone ?? (await core.timezone(guild));
  if (!mine.length) return panel([notice, named(core, TEXT.noReminders)].filter(Boolean).join("\n"), [], COLORS.brand);
  const lines = mine.map((reminder, index) => {
    const rule = ruleOf(reminder);
    const when = rule ? `🔁 ${describeRule(rule).replace(" at ", " ")}` : timestamp(reminder.due_at, "R");
    return say(TEXT.reminderLine, { n: at * 10 + index + 1, when, text: fitText(reminder.text.replace(/\s+/g, " "), 60), where: reminder.channel_id === here ? TEXT.here : channelMention(reminder.channel_id) });
  });
  const rows: Row[] = confirmAll
    ? [row(button("announce:rl:all-yes", TEXT.deleteThem, "danger"), button("announce:rl:0", TEXT.keepThem))]
    : [
      row({ type: "select", customId: "announce:rl:del", placeholder: TEXT.deleteReminder, options: mine.map((reminder, index) => ({ label: fitText(`${at * 10 + index + 1}. ${reminder.text}`, 100), value: String(reminder.id) })) }),
      zoneSelect("announce:rl:zone", TEXT.changeZone),
      row(button("announce:rl:all", TEXT.deleteAll, "danger")),
      ...[pager("announce:rl", at, Math.ceil(total / 10))].filter((found): found is Row => found !== null),
    ];
  const text = [notice, `## ${TEXT.yourReminders}`, ...lines, say(TEXT.yourZone, { zone: zoneName(zone) }), confirmAll ? say(TEXT.confirmDeleteAll, { count: total }) : ""].filter(Boolean).join("\n");
  return panel(text, rows, COLORS.brand);
}

/** The reminders list's buttons and selects (`announce:rl:…`). */
export async function remindersClick(event: InteractionEvent, ctx: Ctx, core: AnnounceCore): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  const action = idParts(event.customId)[1];
  const value = event.values?.[0];
  if (action === "del" && value) {
    const found = await getRow<ReminderRow>(ctx, "announce_reminders", guild, Number(value));
    if (found && found.user_id !== user) return void (await ctx.reply(privately(TEXT.notYours)));
    await ctx.sql.exec("delete from announce_reminders where guild_id = ? and user_id = ? and id = ?", guild, user, Number(value));
    await core.timers.cancel({ guild, kind: "remind", key: value });
  }
  if (action === "zone" && value) await setPerson(ctx, guild, user, { zone: value });
  if (action === "all-yes") {
    // Deleted rows make their remaining timers harmless; no loop over a member's snoozed reminders.
    await ctx.sql.exec("delete from announce_reminders where guild_id = ? and user_id = ? and state = 'pending'", guild, user);
  }
  await show(event, ctx, await remindersCard(ctx, core, guild, user, event.channel, pageOf(event.customId, "announce:rl"), action === "all"));
}
