// `/ticket panel` (Manage Server): posts the panel at once (or updates the one already in the channel), then answers
// with a private card of three optional extras: staff roles, a staff channel (Make one for me), and the FAQ. Every
// click edits that card in place; only the person who ran the command can press its buttons. Also: the staff channel's
// first message, and the staff channel the bot made following Ticket staff (settingsChanged).
import type { ChannelInfo, CommandEvent, Ctx, InteractionEvent, LayoutComponent, LayoutMessage } from "camel-bots";
import { COLORS, card, channelMention, errorText, fitText, formatNumber, joinList, privately, roleMention, timestamp, userMention } from "../core/index.ts";
import { PANELS, TEXT, TICKET_TYPES, type Panel } from "./config.ts";
import type { TicketsCore } from "./settings.ts";
import { countOpen, dropPanel, getFaq, getState, listPanels, pingedPeople, saveFaq, savePanel, saveState, setPings } from "./store.ts";
import { fill, mentions, panelMessage, panelVersion, showPrivately, staffChannelFirst, typeOf } from "./cards.ts";
import { rolePing } from "./staff.ts";

/** What the card says besides its parts: the panel was updated, warnings, one notice, a channel to "Use it anyway". */
interface View { updated?: boolean; warnings?: string[]; notice?: string; anyway?: string; tip?: boolean }

/** Whether @everyone's overwrite in a channel denies a permission. */
const everyoneDenies = (channel: ChannelInfo, guild: string, permission: string) =>
  channel.overwrites.some(found => "role" in found && found.role === guild && (found.deny as string[]).includes(permission));

export async function setupCard(ctx: Ctx, core: TicketsCore, guild: string, user: string, view: View): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const owner = (await ctx.discord.getServer(guild)).owner;
  const helpdesk = core.module("helpdesk");
  const faq = await getFaq(ctx, guild);
  const text = (content: string): LayoutComponent => ({ type: "text", content });
  const how = s.where === "channel" ? (s.category ? fill(TEXT.howChannel, { category: channelMention(s.category) }) : TEXT.howChannelTop) : TEXT.howThread;
  const who = s.logChannel ? fill(TEXT.whoChannel, { channel: channelMention(s.logChannel), people: mentions(await pingedPeople(ctx, guild)) || mentions([owner]) }) : TEXT.whoAdded;
  const handlers = ["you", ...(user === owner ? [] : ["the server's owner"]), ...(await core.staffRoles(guild)).map(roleMention)];
  const roles = s.staffRoles.length ? TEXT.rolesSome : fill(TEXT.rolesNone, { who: joinList(handlers) });
  const faqText = helpdesk ? fill(TEXT.faqHelpdesk, { n: await helpdesk.noteCount(guild) })
    : [TEXT.faqAsk, faq.text ? `${fill(TEXT.faqHas, { n: faq.text.length })}\n-# ${fitText(faq.text.replace(/\s+/g, " "), 300)}` : "", s.faqChannel ? fill(TEXT.faqAlso, { channel: channelMention(s.faqChannel) }) : ""].filter(Boolean).join("\n");
  const components: LayoutComponent[] = [
    text(`## ${view.updated ? TEXT.setupUpdated : TEXT.setupUp}`), text(how), text(who),
    ...(view.warnings ?? []).map(text), ...(view.notice ? [text(view.notice)] : []),
    { type: "separator" },
    text(`${TEXT.rolesAsk}\n${roles}${view.tip && !s.logChannel ? `\n${TEXT.rolesTip}` : ""}`),
    { type: "row", components: [{ type: "roleSelect", customId: "tickets:setup:roles", placeholder: TEXT.rolesPick, min: 0, max: 10, ...(s.staffRoles.length ? { defaults: s.staffRoles } : {}) }] },
    text(`${TEXT.channelAsk}${s.logChannel ? `\n${fill(TEXT.channelNow, { channel: channelMention(s.logChannel) })}` : ""}`),
    { type: "row", components: [{ type: "channelSelect", customId: "tickets:setup:channel", placeholder: TEXT.channelPick, channelTypes: ["text"], max: 1, ...(s.logChannel ? { defaults: [s.logChannel] } : {}) }] },
    ...(view.anyway ? [{ type: "row" as const, components: [{ type: "button" as const, customId: `tickets:setup:anyway:${view.anyway}`, label: TEXT.useAnyway, style: "secondary" as const }] }] : []),
    ...(s.logChannel ? [] : [{ type: "row" as const, components: [{ type: "button" as const, customId: "tickets:setup:make", label: TEXT.makeOne, emoji: "🛠️", style: "secondary" as const }] }]),
    text(faqText),
    ...(helpdesk ? [] : [{ type: "row" as const, components: [{ type: "button" as const, customId: "tickets:setup:faq", label: faq.text ? TEXT.faqReplace : TEXT.faqAdd, emoji: "📝", style: "secondary" as const, modal: "tickets-faq" }] }]),
    { type: "separator" },
    text(helpdesk ? TEXT.aiLineHelpdesk : TEXT.aiLine),
  ];
  return { layout: [{ type: "container", accentColor: COLORS.good, components: components as Exclude<LayoutComponent, { type: "container" }>[] }], ephemeral: true };
}

/** Post (or update in place) a panel in this channel, then the card. A refusal is the card's only words. */
async function postPanel(ctx: Ctx, core: TicketsCore, guild: string, channel: string, user: string, panel: Panel): Promise<LayoutMessage> {
  const s = await core.settings(guild);
  const warnings: string[] = [];
  if (s.where === "thread") {
    // A failed read is no reason to stop: post, and skip the check.
    const info = await ctx.discord.getChannel(channel).catch(() => null);
    if (info && info.type !== "text") return card({ text: TEXT.notText, color: COLORS.bad, ephemeral: true });
    if (info && everyoneDenies(info, guild, "threads")) warnings.push(TEXT.warnThreads);
    if (info) await core.problem(guild, "threads", warnings[0] ?? null);
  }
  const message = panelMessage(panel);
  const here = (await listPanels(ctx, guild)).find(found => found.channel_id === channel && found.panel_id === panel.id);
  let id: string | null = null;
  if (here) {
    // Deleted since: forget it and post a new one.
    id = await ctx.discord.edit(here.message_id, message, channel).then(() => here.message_id, async () => (await dropPanel(ctx, guild, here.message_id), null));
  }
  if (!id) {
    const posted = await core.post({ guild, channel, purpose: "panel" }, message);
    if (!posted.ok) return card({ text: fill(TEXT.cantPostPanel, { why: posted.text }), color: COLORS.bad, ephemeral: true });
    id = posted.id;
  }
  await savePanel(ctx, guild, { message_id: id, panel_id: panel.id, channel_id: channel, posted_by: user, posted_at: here?.message_id === id ? here.posted_at : Date.now(), version: panelVersion(panel) });
  // On the ping list from the start (turning pings off before stays off), and the setup person while Ticket staff is empty.
  await setPings(ctx, guild, user, TICKET_TYPES.map(type => type.id), true, true);
  if (!(await getState(ctx, guild)).setup_by) await saveState(ctx, guild, { setup_by: user });
  return setupCard(ctx, core, guild, user, { updated: here?.message_id === id, warnings });
}

export async function panelCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  if (!event.guild) return void (await ctx.reply(privately(TEXT.notInServer)));
  if (PANELS.length === 1) return void (await ctx.reply(await postPanel(ctx, core, event.guild, event.channel, event.user.id, PANELS[0]!)));
  await ctx.reply(card({
    title: TEXT.whichPanel, ephemeral: true,
    rows: [{ type: "row", components: [{ type: "select", customId: "tickets:setup:panel", options: PANELS.slice(0, 25).map(panel => ({
      label: fitText(panel.title, 100), value: panel.id,
      description: fitText(fill(TEXT.panelOffers, { types: joinList(panel.types.map(id => typeOf(id)?.name ?? id)) }), 100),
    })) }] }],
  }));
}

/** The staff channel's first message, then the setting: a channel the bot can't post in is caught here. */
async function useChannel(ctx: Ctx, core: TicketsCore, guild: string, channel: string, anyway: boolean): Promise<View> {
  const info = anyway ? null : await ctx.discord.getChannel(channel).catch(() => null);
  if (info && !everyoneDenies(info, guild, "view")) return { notice: fill(TEXT.everyoneSees, { channel: channelMention(channel) }), anyway: channel };
  const posted = await core.post({ guild, channel, purpose: "staff" }, staffChannelFirst());
  if (!posted.ok) return { notice: fill(TEXT.cantPostStaff, { channel: channelMention(channel) }) };
  await core.setSetting(guild, "logChannel", channel);
  return {};
}

/** Make one for me: a private #ticket-staff for Ticket staff and the presser, which the bot owns. */
async function makeStaffChannel(ctx: Ctx, core: TicketsCore, guild: string, user: string): Promise<View> {
  const s = await core.settings(guild);
  let made: string;
  try {
    made = (await ctx.discord.createChannel({ name: "ticket-staff", members: [user], roles: s.staffRoles.slice(0, 24), topic: TEXT.staffTopic })).id;
  } catch (error) {
    return { notice: fill(TEXT.cantAddOther, { why: errorText(error) }) };
  }
  await core.setSetting(guild, "logChannel", made);
  await saveState(ctx, guild, { made_channel: made, made_roles: s.staffRoles });
  await core.post({ guild, channel: made, purpose: "staff" }, staffChannelFirst());
  return { notice: fill(s.staffRoles.length ? TEXT.made : TEXT.madeAlone, { channel: channelMention(made) }) };
}

/** Let Ticket staff into the staff channel the bot made (and take out roles that left it). */
export async function syncStaffChannel(ctx: Ctx, core: TicketsCore, guild: string): Promise<void> {
  const state = await getState(ctx, guild);
  if (!state.made_channel) return;
  const roles = (await core.settings(guild)).staffRoles;
  for (const role of roles.filter(found => !state.made_roles.includes(found))) {
    await ctx.discord.setPermissions(state.made_channel, { role }, { allow: ["view", "send", "history"] }).catch(error => core.log(`staff channel: ${errorText(error)}`));
  }
  for (const role of state.made_roles.filter(found => !roles.includes(found))) await ctx.discord.setPermissions(state.made_channel, { role }, null).catch(() => undefined);
  await saveState(ctx, guild, { made_roles: roles });
}

/** A click on the setup card (`tickets:setup:<action>`), or its FAQ form sent. */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, action: string, arg: string): Promise<void> {
  const guild = event.guild!, user = event.user.id;
  let view: View = {};
  if (action === "panel") {
    const panel = PANELS.find(found => found.id === event.values?.[0]);
    if (!panel) return;
    const shown = await postPanel(ctx, core, guild, event.channel, user, panel);
    return showPrivately(ctx, event, shown);
  }
  if (action === "roles") {
    await core.setSetting(guild, "staffRoles", event.values ?? []);
    await syncStaffChannel(ctx, core, guild);
    view = { tip: (event.values ?? []).length > 0 };
  } else if (action === "channel" && event.values?.[0]) view = await useChannel(ctx, core, guild, event.values[0], false);
  else if (action === "anyway" && arg) view = await useChannel(ctx, core, guild, arg, true);
  else if (action === "make") view = await makeStaffChannel(ctx, core, guild, user);
  else if (action === "faq") {
    const text = fitText((event.fields?.faq ?? "").trim(), 4_000);
    await saveFaq(ctx, guild, { ...(await getFaq(ctx, guild)), text });
    view = { notice: text ? fill(TEXT.faqSaved, { n: text.length }) : TEXT.faqCleared };
  }
  const shown = await setupCard(ctx, core, guild, user, view);
  await showPrivately(ctx, event, shown);
}

/** The Tickets page's lines: panels, the FAQ, who is pinged, how many are open; a Ping a role that can't ping. */
export async function panelText(guild: string, ctx: Ctx, core: TicketsCore): Promise<string> {
  const s = await core.settings(guild);
  const [panels, faq, people, open] = [await listPanels(ctx, guild), await getFaq(ctx, guild), await pingedPeople(ctx, guild), await countOpen(ctx, guild)];
  const faqParts = [faq.text ? fill(TEXT.pageFaqTyped, { n: formatNumber(faq.text.length) }) : "", s.faqChannel && !core.module("helpdesk") ? channelMention(s.faqChannel) : ""].filter(Boolean);
  const lines = [
    panels.length ? fill(TEXT.pagePanels, { panels: panels.map(panel => `${channelMention(panel.channel_id)} (${timestamp(panel.posted_at)})`).join(", ") }) : "",
    faqParts.length ? fill(TEXT.pageFaq, { faq: faqParts.join(", plus ") }) : "",
    people.length ? fill(TEXT.pagePinged, { people: people.map(userMention).join(", ") }) : "",
    open ? fill(TEXT.pageOpen, { n: open }) : "",
  ].filter(Boolean).join(" ");
  const role = s.pingRole && !(await rolePing(ctx, guild, s)) ? fill(TEXT.roleUnpingable, { role: roleMention(s.pingRole) }) : "";
  return [lines, role].filter(Boolean).join("\n");
}

/** /settings changed Ticket staff (here or General's) or the staff channel. */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: TicketsCore): Promise<void> {
  if (changed.includes("staffRoles")) await syncStaffChannel(ctx, core, guild);
  const channel = (await core.settings(guild)).logChannel;
  if (changed.includes("logChannel") && channel) await core.post({ guild, channel, purpose: "staff" }, staffChannelFirst());
}

