// `/ticket panel` (Manage Server): posts the panel at once (or updates the one already in the channel), then answers
// with a private card of three optional extras: staff roles, a staff channel (Make one for me), and the FAQ. Every
// click edits that card in place; only the person who ran the command can press its buttons. Also: the staff channel's
// first message, the staff channel the bot made following Ticket staff, and the Tickets page's lines in /settings.
import type { ChannelInfo, ChannelPermissions, CommandEvent, Ctx, InteractionEvent, LayoutComponent, LayoutMessage } from "camel-bots";
import { COLORS, card, channelMention, errorText, fitText, formatNumber, isBusy, joinList, roleMention, timestamp, userMention, type Timer } from "../core/index.ts";
import { PANELS, ROLE_PINGS, TEXT, TICKET_TYPES, type Panel } from "./config.ts";
import type { SETTINGS, TicketsCore } from "./settings.ts";
import { countOpen, dropPanel, getFaq, getState, listPanels, pingList, saveFaq, savePanel, saveState, setPings } from "./store.ts";
import { button, fill, mentions, orBusy, orNull, panelMessage, panelVersion, row, showAfterChange, showPrivately, staffChannelFirst, tell, typeOf } from "./cards.ts";
import { refuse, rolePing, setAccess, type Result } from "./staff.ts";

/** What the card says besides its parts: the panel was updated, warnings, one notice, a channel to "Use it anyway". */
interface View { updated?: boolean; warnings?: string[]; notice?: string; anyway?: string; tip?: boolean }

/** Whether @everyone's overwrite in a channel denies a permission. */
const everyoneDenies = (channel: ChannelInfo, guild: string, permission: string) =>
  channel.overwrites.some(found => "role" in found && found.role === guild && (found.deny as string[]).includes(permission));

export async function setupCard(ctx: Ctx, core: TicketsCore, guild: string, user: string, view: View): Promise<LayoutMessage> {
  // Drawn after a press may have changed Discord (a channel made, a staff role let in, a panel posted): a busy Discord
  // here must not undo what Discord kept, so the owner is then only "the server's owner", not named.
  const s = await core.settings(guild), owner = await ctx.discord.getServer(guild).then(found => found.owner, error => { if (isBusy(error)) return null; throw error; });
  const helpdesk = core.module("helpdesk"), faq = await getFaq(ctx, guild);
  const text = (content: string): LayoutComponent => ({ type: "text", content });
  const how = s.where === "thread" ? TEXT.howThread : s.category ? fill(TEXT.howChannel, { category: channelMention(s.category) }) : TEXT.howChannelTop;
  const who = s.logChannel ? fill(TEXT.whoChannel, { channel: channelMention(s.logChannel), people: mentions(await pingList(ctx, guild, null)) || (owner ? userMention(owner) : "the server's owner") }) : TEXT.whoAdded;
  const handlers = ["you", ...(user === owner ? [] : ["the server's owner"]), ...(await core.staffRoles(guild)).map(roleMention)];
  const roles = s.staffRoles.length ? TEXT.rolesSome : fill(TEXT.rolesNone, { who: joinList(handlers) });
  const faqText = helpdesk ? fill(TEXT.faqHelpdesk, { n: await helpdesk.noteCount(guild) }) : [TEXT.faqAsk,
    faq.text ? `${fill(TEXT.faqHas, { n: faq.text.length })}\n-# ${fitText(faq.text.replace(/\s+/g, " "), 300)}` : "",
    s.faqChannel ? fill(TEXT.faqAlso, { channel: channelMention(s.faqChannel) }) : ""].filter(Boolean).join("\n");
  const components: LayoutComponent[] = [
    text(`## ${view.updated ? TEXT.setupUpdated : TEXT.setupUp}`), text(how), text(who), ...(view.warnings ?? []).map(text), ...(view.notice ? [text(view.notice)] : []),
    { type: "separator" },
    text([TEXT.rolesAsk, roles, view.tip && !s.logChannel ? TEXT.rolesTip : ""].filter(Boolean).join("\n")),
    row({ type: "roleSelect", customId: "tickets:setup:roles", placeholder: TEXT.rolesPick, min: 0, max: 10, defaults: s.staffRoles }),
    text(s.logChannel ? `${TEXT.channelAsk}\n${fill(TEXT.channelNow, { channel: channelMention(s.logChannel) })}` : TEXT.channelAsk),
    row({ type: "channelSelect", customId: "tickets:setup:channel", placeholder: TEXT.channelPick, channelTypes: ["text"], max: 1, ...(s.logChannel ? { defaults: [s.logChannel] } : {}) }),
    ...(view.anyway ? [row(button(`tickets:setup:anyway:${view.anyway}`, TEXT.useAnyway))] : []),
    ...(s.logChannel ? [] : [row(button("tickets:setup:make", TEXT.makeOne, "🛠️"))]),
    text(faqText),
    ...(helpdesk ? [] : [row(button("tickets:setup:faq", faq.text ? TEXT.faqReplace : TEXT.faqAdd, "📝", "secondary", "tickets-faq"))]),
    ...(s.ai === "off" ? [] : [{ type: "separator" } as const, text(`-# ${[TEXT.aiRead, s.transcripts ? TEXT.aiClosed : "", s.ai === "answer" ? (helpdesk ? TEXT.aiAnswersHelpdesk : TEXT.aiAnswers) : "", TEXT.aiTurnOff].filter(Boolean).join(" ")}`)]),
  ];
  return { layout: [{ type: "container", accentColor: COLORS.good, components: components as Array<Exclude<LayoutComponent, { type: "container" }>> }], ephemeral: true };
}

/** Post (or update in place) a panel in this channel, then the card. A refusal is the card's only words. */
export async function postPanelNow(ctx: Ctx, core: TicketsCore, guild: string, channel: string, user: string, panel: Panel): Promise<Result<{ updated: boolean; warnings: string[] }>> {
  const s = await core.settings(guild);
  const warnings: string[] = [];
  if (s.where === "thread") {
    // A channel that can't be read is no reason to stop: post, and skip the check.
    const info = await ctx.discord.getChannel(channel).catch(orNull);
    if (info && info.type !== "text") return refuse("discord", "notText", TEXT.notText);
    if (info && everyoneDenies(info, guild, "threads")) warnings.push(TEXT.warnThreads);
    if (info) await core.problem(guild, "threads", warnings[0] ?? null);
  }
  const message = panelMessage(panel);
  const here = (await listPanels(ctx, guild)).find(found => found.channel_id === channel && found.panel_id === panel.id);
  // A panel deleted since is forgotten, and a new one posted.
  const updated = !!here && (await ctx.discord.edit(here.message_id, message, channel).then(() => true, () => dropPanel(ctx, guild, here.message_id).then(() => false)));
  let id = here?.message_id ?? "";
  if (!updated) {
    const posted = await core.post({ guild, channel, purpose: "panel" }, message);
    if (!posted.ok) return refuse("discord", "cantPost", fill(TEXT.cantPostPanel, { why: posted.text }));
    id = posted.id;
  }
  await savePanel(ctx, guild, { message_id: id, panel_id: panel.id, channel_id: channel, posted_at: updated ? here!.posted_at : Date.now(), version: panelVersion(panel) }, user);
  // On the ping list from the start (pings turned off before stay off), and the setup person while Ticket staff is empty.
  await setPings(ctx, guild, user, TICKET_TYPES.map(type => type.id), true, true);
  if (!(await getState(ctx, guild)).setup_by) await saveState(ctx, guild, { setup_by: user });
  return { ok: true, said: updated ? "updated" : "posted", text: "", updated, warnings };
}

/** Post the panel, then `show` the setup card: after the post, a failed card never fails the event (showAfterChange). */
async function postPanel(ctx: Ctx, core: TicketsCore, guild: string, channel: string, user: string, panel: Panel, show: (message: LayoutMessage) => Promise<unknown>): Promise<void> {
  const result = await postPanelNow(ctx, core, guild, channel, user, panel);
  if (!result.ok) return orBusy(show(card({ text: result.text, color: COLORS.bad, ephemeral: true })));
  await showAfterChange(ctx, core, async () => show(await setupCard(ctx, core, guild, user, result)));
}

export async function panelCommand(event: CommandEvent, ctx: Ctx, core: TicketsCore): Promise<void> {
  if (!event.guild) return tell(ctx, TEXT.notInServer);
  if (PANELS.length === 1) return postPanel(ctx, core, event.guild, event.channel, event.user.id, PANELS[0]!, message => ctx.reply(message));
  const options = PANELS.slice(0, 25).map(panel => ({
    label: fitText(panel.title, 100), value: panel.id, description: fitText(fill(TEXT.panelOffers, { types: joinList(panel.types.map(id => typeOf(id)?.name ?? id)) }), 100),
  }));
  await ctx.reply(card({ title: TEXT.whichPanel, ephemeral: true, rows: [row({ type: "select", customId: "tickets:setup:panel", options })] }));
}

/** The staff channel's first message, then the setting: a channel the bot can't post in is caught here, not at a ticket. */
async function useChannel(ctx: Ctx, core: TicketsCore, guild: string, channel: string, anyway: boolean): Promise<View> {
  const info = anyway ? null : await ctx.discord.getChannel(channel).catch(orNull);
  if (info && !everyoneDenies(info, guild, "view")) return { notice: fill(TEXT.everyoneSees, { channel: channelMention(channel) }), anyway: channel };
  if (!(await core.post({ guild, channel, purpose: "staff" }, staffChannelFirst())).ok) return { notice: fill(TEXT.cantPostStaff, { channel: channelMention(channel) }) };
  await core.setSetting(guild, "logChannel", channel);
  return {};
}

/** Make one for me: a private #ticket-staff for Ticket staff and the presser, which the bot owns (so it can always post). */
async function makeStaffChannel(ctx: Ctx, core: TicketsCore, guild: string, user: string): Promise<View> {
  const s = await core.settings(guild), roles = s.staffRoles;
  // Only while there's none: a second press (a double click, or the card open twice) never makes another.
  if (s.logChannel) return { notice: fill(TEXT.staffChannelAlready, { channel: channelMention(s.logChannel) }) };
  const made = await ctx.discord.createChannel({ name: "ticket-staff", members: [user], roles: roles.slice(0, 24), topic: TEXT.staffTopic }).then(found => found.id, errorText);
  if (!/^\d+$/.test(made)) return { notice: fill(TEXT.cantAddOther, { why: made }) };
  await core.setSetting(guild, "logChannel", made);
  await saveState(ctx, guild, { made_channel: made, made_roles: roles });
  await core.post({ guild, channel: made, purpose: "staff" }, staffChannelFirst());
  return { notice: fill(roles.length ? TEXT.made : TEXT.madeAlone, { channel: channelMention(made) }) };
}

/**
 * Let Ticket staff into the staff channel the bot made (and take out roles no longer in it). Only the roles Discord
 * changed are saved as done: a refusal is on the Tickets page, and its roles are tried again at the next change.
 * Every role it may let in is saved before Discord changes, so a sync cut short by a busy Discord forgets none; the
 * `sync` timer after it (`full`) lets in every Ticket staff role again, as that one may have saved some it never reached.
 */
async function syncStaffChannel(ctx: Ctx, core: TicketsCore, guild: string, full = false): Promise<void> {
  const state = await getState(ctx, guild), roles = (await core.settings(guild)).staffRoles;
  if (!state.made_channel) return;
  await saveState(ctx, guild, { made_roles: [...new Set([...state.made_roles, ...roles])] });
  const added = full ? roles : roles.filter(found => !state.made_roles.includes(found)), removed = state.made_roles.filter(found => !roles.includes(found));
  const allow: ChannelPermissions = { allow: ["view", "send", "history"] };
  const changes: Array<[string, ChannelPermissions | null]> = [...added.map(role => [role, allow] as [string, ChannelPermissions]), ...removed.map(role => [role, null] as [string, null])];
  const done = await setAccess(ctx, core, guild, state.made_channel, changes, "access");
  await saveState(ctx, guild, { made_roles: [...new Set([...state.made_roles.filter(role => !removed.includes(role) || !done.includes(role)), ...added.filter(role => done.includes(role))])] });
}

/**
 * A click on the setup card (`tickets:setup:<action>`), or its FAQ form sent. `/ticket panel` needs Manage Server, but
 * its private card stays pressable, so every press needs it too, as the press itself carries it (free, and fresh), as
 * verification's setup card does: a manager demoted since can't use an old card.
 */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: TicketsCore, action: string, arg: string): Promise<void> {
  const guild = event.guild!, user = event.user.id, picked = event.values ?? [];
  if (!event.permissions?.some(permission => permission === "manageServer" || permission === "administrator")) return tell(ctx, TEXT.setupNeedsManager);
  let view: View = {};
  if (action === "panel") {
    const panel = PANELS.find(found => found.id === picked[0]);
    return panel ? postPanel(ctx, core, guild, event.channel, user, panel, message => showPrivately(ctx, event, message)) : undefined;
  }
  if (action === "roles") {
    // As /settings and the page check it: this server's roles, never @everyone or a bot's or an integration's.
    const check = await core.checkSettingIn(guild, "staffRoles", picked);
    if (!check.ok) view = { notice: check.words };
    else {
      // Then as /settings and the page: the module's settingsChanged, so a busy Discord keeps the change and the staff
      // channel follows by the `sync` timer. The card's words claim nothing about the channel.
      await core.setSetting(guild, "staffRoles", check.value as string[]);
      await settingsChanged(guild, ["staffRoles"], ctx, core);
      view = { tip: picked.length > 0 };
    }
  } else if (action === "channel" && picked[0]) view = await useChannel(ctx, core, guild, picked[0], false);
  else if (action === "anyway") view = await useChannel(ctx, core, guild, arg, true);
  else if (action === "make") view = await makeStaffChannel(ctx, core, guild, user);
  else if (action === "faq") {
    view = { notice: (await saveFaqText(ctx, guild, event.fields?.faq ?? "")).text };
  }
  // A press may have changed Discord (a channel made, staff let in, a panel posted): a failed card never undoes it.
  await showAfterChange(ctx, core, async () => showPrivately(ctx, event, await setupCard(ctx, core, guild, user, view)));
}

/** The Tickets page's lines: panels, the FAQ, who is pinged, how many are open; a Ping a role that can't ping. */
export async function panelText(guild: string, ctx: Ctx, core: TicketsCore): Promise<string> {
  const s = await core.settings(guild), panels = await listPanels(ctx, guild), faq = await getFaq(ctx, guild), people = await pingList(ctx, guild, null), open = await countOpen(ctx, guild);
  const faqParts = [faq.text ? fill(TEXT.pageFaqTyped, { n: formatNumber(faq.text.length) }) : "", s.faqChannel && !core.module("helpdesk") ? channelMention(s.faqChannel) : ""].filter(Boolean);
  const lines = [
    panels.length ? fill(TEXT.pagePanels, { panels: panels.map(panel => `${channelMention(panel.channel_id)} (${timestamp(panel.posted_at)})`).join(", ") }) : "",
    faqParts.length ? fill(TEXT.pageFaq, { faq: faqParts.join(", plus ") }) : "",
    people.length ? fill(TEXT.pagePinged, { people: people.map(userMention).join(", ") }) : "", open ? fill(TEXT.pageOpen, { n: open }) : "",
  ];
  const role = ROLE_PINGS && s.pingRole && !(await rolePing(ctx, guild, s)) ? fill(TEXT.roleUnpingable, { role: roleMention(s.pingRole) }) : "";
  return [lines.filter(Boolean).join(" "), role].filter(Boolean).join("\n");
}

/** The `sync` timer: the staff channel follows Ticket staff, after a busy Discord. */
export const syncTimer = (timer: Timer, ctx: Ctx, core: TicketsCore) => syncStaffChannel(ctx, core, timer.guild, true);

/**
 * /settings changed Ticket staff or the staff channel: the channel the bot made follows, a new one gets its first message.
 * The change is kept whatever happens here, so a busy Discord isn't lost with the hook: a timer does it a minute later.
 */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: TicketsCore): Promise<void> {
  if (changed.includes("staffRoles")) {
    await syncStaffChannel(ctx, core, guild).catch(async error => {
      if (!isBusy(error)) throw error;
      await core.timers.set({ guild, kind: "sync", key: guild, when: 60_000 });
    });
  }
  const channel = (await core.settings(guild)).logChannel;
  if (changed.includes("logChannel") && channel) await core.post({ guild, channel, purpose: "staff" }, staffChannelFirst());
}

/** The same typed FAQ save for the setup form and the page. */
export async function saveFaqText(ctx: Ctx, guild: string, text: string): Promise<Result> {
  text = fitText(text.trim(), 4_000);
  await saveFaq(ctx, guild, { ...(await getFaq(ctx, guild)), text });
  return { ok: true, said: text ? "faqSaved" : "faqCleared", text: text ? fill(TEXT.faqSaved, { n: text.length }) : TEXT.faqCleared };
}

/** Shared with /settings and the page; unused fields must not be written through either door. */
export const hidden = (guild: string, ctx: Ctx, core: TicketsCore): Array<keyof typeof SETTINGS> =>
  [...(core.module("helpdesk") ? (["faqChannel"] as const) : []), ...(ROLE_PINGS ? [] : (["pingRole"] as const))];
