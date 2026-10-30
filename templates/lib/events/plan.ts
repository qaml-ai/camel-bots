// Planning an event (events.md §5.4): `plan` opens its form; the submit makes a draft and a private preview (the card as
// it will look, where it posts, the reminder before it, the channel check). Post it checks the channel again (no
// same-channel pass: reminders and card edits come later, from timers), saves the event, then posts the card.
import type { Ctx, InteractionEvent, Message } from "camel-bots";
import { COLORS, channelMention, idParts, parseWhen, timestamp, zonedParts, type When } from "../core/index.ts";
import { DEFAULT_TIME, EVENT_LENGTH, MAX_EVENTS, TEXT } from "./config.ts";
import { pingRoleOf, type EventsCore } from "./settings.ts";
import { deleteEvent, getDraft, getEvent, insertEvent, patchEvent, saveDraft, updateDraft, type EventRow } from "./store.ts";
import { arm } from "./timeline.ts";
import { button, channelSelect, checkChannel, checkLine, clockText, describeRule, eventCard, jump, named, panel, passes, postTo, quietTitle, row, say, show, zoneName, zoneSelect } from "./views.ts";

/** What plan's form said (every field optional, since Change opens the same form), and the preview's choices since. */
interface EventDraft { title: string; when: string; where: string; details: string; spots: string; channel: string; home: string; remind: string; ampm?: "am" | "pm"; role?: boolean }

/** A form's answer, kept when left empty, removed with "none". */
export const keepOr = (typed: string | undefined, old: string) => (!typed?.trim() ? old : /^none$/i.test(typed.trim()) ? "" : typed.trim());
/** Spots: a number, empty to keep, "none" for no limit. */
export const spotsOf = (typed: string | undefined, old: number | null) => {
  const text = typed?.trim() ?? "";
  return !text ? old : /^none$/i.test(text) ? null : Number.isInteger(+text) && +text > 0 ? Math.min(+text, 10_000) : old;
};

/** An event's typed time. An hour without am or pm is PM (8 is 8 PM: game nights). Weekly repeats only. */
export function readEventTime(typed: string, zone: string, ampm: "am" | "pm" = "pm"): { when?: When; error?: string } {
  const read = parseWhen(typed, Date.now(), zone, { ampm, time: DEFAULT_TIME });
  if (!("error" in read)) return read.repeat && read.repeat.kind !== "weekly" ? { error: TEXT.weeklyOnly } : { when: read };
  const words: Record<string, string> = { unknown: TEXT.unclear, month: TEXT.month, far: TEXT.far, often: TEXT.weeklyOnly };
  return { error: read.suggest ? say(TEXT.past, { when: timestamp(read.suggest, "F") }) + " Type it that way to use it." : words[read.error] ?? read.text };
}

/** plan's form submitted: a new draft (replacing an older one), and its preview. */
export async function planForm(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const f = event.fields ?? {};
  const draft: EventDraft = {
    title: keepOr(f.title, ""), when: keepOr(f.when, ""), where: keepOr(f.where, ""), details: keepOr(f.details, ""), spots: f.spots?.trim() ?? "",
    channel: settings.eventChannel ?? event.channel, home: event.channel, remind: settings.eventReminder,
  };
  await ctx.reply(await preview(ctx, core, guild, await saveDraft(ctx, guild, event.user.id, "event", draft), draft, event.user.id, event.user.name));
}

/** A draft as the event it would be (shown in the preview, and saved). */
function asEvent(draft: EventDraft, when: When, host: string, name: string, role: boolean): Omit<EventRow, "guild_id" | "id"> {
  const now = Date.now();
  return {
    channel_id: draft.channel, message_id: null, home_channel_id: draft.home, host_id: host, host_name: name, title: quietTitle(draft.title.slice(0, 100)), details: draft.details.slice(0, 1_000),
    place: draft.where.slice(0, 100), starts_at: when.at, ends_at: when.at + (when.length ?? EVENT_LENGTH), zone: when.zone, spots: spotsOf(draft.spots, null), remind: draft.remind,
    rule: when.repeat ? JSON.stringify(when.repeat) : null, series_id: 0, series_at: null, series_zone: null, series_len: null, next_step: null, next_at: null, state: "scheduled", card_gone: 0, ping_role: role ? 1 : 0,
    next_id: null, created_at: now, updated_at: now,
  };
}

/** The preview: the card as it will look, then where and when, the reminder, the checks, and the buttons. */
async function preview(ctx: Ctx, core: EventsCore, guild: string, n: number, draft: EventDraft, host: string, name: string): Promise<Message> {
  const id = `events:e:${n}`;
  const change = button(`${id}:change`, TEXT.change, "secondary", { modal: "events-event" });
  if (!draft.title || !draft.when) return panel(draft.title ? TEXT.needWhen : TEXT.needName, [row({ ...change, label: TEXT.tryAgain, style: "primary" }, button(`${id}:cancel`, TEXT.cancel))]);
  const settings = await core.settings(guild);
  const zone = await core.timezone(guild);
  const noZone = zone === "UTC" && !(await ctx.kv.get(`events:utc:${guild}`));
  const askZone = noZone && await core.isStaff(guild, host);
  const { when, error } = readEventTime(draft.when, zone, draft.ampm);
  if (!when) return panel(error!, [row({ ...change, style: "primary" }, button(`${id}:cancel`, TEXT.cancel))]);
  const check = await checkChannel(ctx, core, guild, draft.channel);
  const role = pingRoleOf(settings) && (draft.role ?? true) ? pingRoleOf(settings) : null;
  const card = eventCard({ guild_id: guild, id: 0, ...asEvent(draft, when, host, name, !!role) }, [], { preview: true }) as { layout: never[] };
  const lines = [
    say(TEXT.postsIn, { channel: channelMention(draft.channel), remind: (TEXT.remindChoices[draft.remind] ?? "").toLowerCase() }) + (when.repeat ? say(TEXT.repeats, { rule: describeRule(when.repeat) }) : ""),
    noZone ? (askZone ? TEXT.noZone : TEXT.noZoneMember) : say(TEXT.zoneLine, { zone: zoneName(when.zone), clock: timestamp(when.at, "t") }),
    checkLine(check, draft.channel),
    role ? TEXT.pingsRole : "",
  ];
  const hour = when.ambiguous ? zonedParts(when.at, when.zone) : null;
  const options = Object.entries(TEXT.remindChoices).map(([value, label]) => ({ label, value }));
  const controls = [
    { type: "text" as const, content: lines.filter(Boolean).join("\n") },
    row(channelSelect(`${id}:chan`, TEXT.elsewhere, draft.channel)),
    row({ type: "select", customId: `${id}:remind`, placeholder: TEXT.remindChoices[draft.remind] ?? "", options }),
    ...(askZone ? [zoneSelect(`${id}:zone`)] : []),
    row(passes(check) ? button(`${id}:post`, TEXT.postIt, "primary") : button(`${id}:check`, TEXT.checkAgain, "primary"), change, button(`${id}:cancel`, TEXT.cancel)),
    row(hour && button(`${id}:flip`, say(TEXT.makeIt, { time: clockText(`${(hour.hour + 12) % 24}:${hour.minute}`) })), !!pingRoleOf(settings) && button(`${id}:role`, say(TEXT.rolePing, { state: role ? TEXT.on : TEXT.off }))),
  ].filter(component => component.type !== "row" || component.components.length);
  return { layout: [...card.layout, { type: "container", accentColor: COLORS.muted, components: controls as never }], ephemeral: true };
}

/** A click on a preview (`events:e:<draft>:<action>`): each edits it in place. */
export async function draftClick(event: InteractionEvent, ctx: Ctx, core: EventsCore): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  const [, n, action] = idParts(event.customId);
  const draft = await getDraft<EventDraft>(ctx, guild, user, "event", Number(n));
  if (typeof draft === "string") return void (await show(event, ctx, panel(draft === "expired" ? named(core, TEXT.expired) : TEXT.newer)));
  const value = event.values?.[0];
  if (action === "cancel") {
    await updateDraft(ctx, guild, user, "event", null);
    return void (await show(event, ctx, panel(TEXT.notPosted)));
  }
  if (action === "post") return postEvent(event, ctx, core, Number(n), draft);
  if (action === "check") await checkChannel(ctx, core, guild, draft.channel, true);
  if (action === "chan" && value) draft.channel = value;
  if (action === "remind" && value) draft.remind = value;
  if (action === "flip") draft.ampm = (draft.ampm ?? "pm") === "pm" ? "am" : "pm";
  if (action === "role") draft.role = !(draft.role ?? true);
  // Picking a zone sets the server's (core keeps it); When is read again in it.
  if (action === "zone" && value && await core.isStaff(guild, user)) {
    await core.setGeneral(guild, "timezone", value);
    if (value === "UTC") await ctx.kv.set(`events:utc:${guild}`, true);
  }
  if (action === "change") {
    const f = event.fields ?? {};
    Object.assign(draft, { title: keepOr(f.title, draft.title), where: keepOr(f.where, draft.where), details: keepOr(f.details, draft.details), spots: f.spots?.trim() || draft.spots });
    if (f.when?.trim()) Object.assign(draft, { when: f.when.trim(), ampm: undefined });
  }
  await updateDraft(ctx, guild, user, "event", draft);
  await show(event, ctx, await preview(ctx, core, guild, Number(n), draft, user, event.user.name));
}

/** Post it: checked again, saved, then the card posted (a card Discord refuses saves nothing). */
async function postEvent(event: InteractionEvent, ctx: Ctx, core: EventsCore, n: number, draft: EventDraft): Promise<void> {
  const guild = event.guild!;
  const settings = await core.settings(guild);
  const { when } = readEventTime(draft.when, await core.timezone(guild), draft.ampm);
  const again = async (notice?: string) => void (await show(event, ctx, notice ? panel(notice, [row(button(`events:e:${n}:check`, TEXT.checkAgain, "primary"))]) : await preview(ctx, core, guild, n, draft, event.user.id, event.user.name)));
  if (!when || !passes(await checkChannel(ctx, core, guild, draft.channel))) return again();
  const [{ n: planned } = { n: 0 }] = await ctx.sql.query<{ n: number }>("select count(*) as n from events_events where guild_id = ? and state in ('scheduled', 'live')", guild);
  if (planned >= MAX_EVENTS) return void (await show(event, ctx, panel(named(core, TEXT.tooMany))));
  const role = pingRoleOf(settings) && (draft.role ?? true) ? pingRoleOf(settings) : null;
  const id = await insertEvent(ctx, guild, asEvent(draft, when, event.user.id, event.user.name, !!role));
  await patchEvent(ctx, guild, id, { series_id: id });
  const saved = (await getEvent(ctx, guild, id))!;
  const sent = await postTo(core, { guild, channel: saved.channel_id, purpose: `event-${id}` }, eventCard(saved, [], { role }));
  if (!sent.ok) {
    await deleteEvent(ctx, guild, id);
    await core.problem(guild, `event-${id}`, null);
    return again(sent.problem === "busy" ? TEXT.checkPost : `⚠️ ${sent.text}`);
  }
  await patchEvent(ctx, guild, id, { message_id: sent.id });
  await arm(ctx, core, { ...saved, message_id: sent.id });
  await updateDraft(ctx, guild, event.user.id, "event", null);
  await show(event, ctx, panel(say(TEXT.eventUp, { id, channel: channelMention(saved.channel_id), link: jump(guild, saved.channel_id, sent.id) }), [], COLORS.good));
}
