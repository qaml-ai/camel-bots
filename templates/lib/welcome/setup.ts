// The two-minute setup (`welcome setup`, Manage Server, private): a live preview of the welcome card as the staff
// member would get it, a checklist of what works and what doesn't (with the joins probe), pickers for the welcome
// channel, the guide and join roles, forms for the words, the rules and role menus, Post Start here card, Send a test,
// and core's /settings page for the rest. Every change saves at once and redraws the panel in place.
import type { Ctx, GuildRole, InteractionEvent, LayoutMessage, ServerInfo } from "camel-bots";
import { channelMention, fillTemplate, fitText, joinList, plural, roleMention } from "../core/index.ts";
import { GUIDE_NOTES, ROLE_PINGS } from "./config.ts";
import { PAGE } from "./copy.ts";
import { SETTINGS, type WelcomeCore, type WelcomeSettings } from "./settings.ts";
import { getState, setState, type State } from "./store.ts";
import { welcomeChannel } from "./batch.ts";
import { box, button, cardBase, defaults, isDiscordFile, pictureUrl, row, singleCard, text, type CardBase } from "./cards.ts";
import { checkPicks, staffSounding } from "./roles.ts";
import { probeJoins, welcomeWhen } from "./join.ts";
import { postStart, refreshStart } from "./start.ts";
import { couldntPost } from "./later.ts";

type Staff = { id: string; name: string; avatar?: string };

/** "Discord isn't telling me when people join…", for setup and /settings. */
export const NO_JOINS = "⚠️ Discord isn't telling me when people join right now, so I can't welcome them as they arrive. Until it does, I welcome people when they press I agree on the rules. Post the Start here card where new people land, and pin it.\n-# A bot with its own Discord app needs Server Members Intent. Its owner turns it on in the Discord Developer Portal, on the Bot page.";

/**
 * The guide's channels kept with their names (the picker's `resolved`, else listChannels), and a note filled in from
 * its name for each new one ("#rules": "Read these first.").
 */
export async function saveGuide(ctx: Ctx, guild: string, ids: readonly string[], resolved: Record<string, { name: string }> = {}): Promise<void> {
  const notes = { ...(await getState(ctx, guild)).notes };
  const listed = ids.every(id => resolved[id] || notes[id]) ? [] : await ctx.discord.listChannels(guild);
  for (const id of ids) {
    const name = resolved[id]?.name ?? listed.find(channel => channel.id === id)?.name ?? notes[id]?.name ?? "";
    notes[id] = { name, note: notes[id]?.note ?? GUIDE_NOTES.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? "" };
  }
  await setState(ctx, guild, { notes });
}

/** A ping role nobody may mention can't be pinged by the bot either: what to tell staff, or "". */
export function pingProblem(settings: WelcomeSettings, roles: readonly GuildRole[]): string {
  const role = roles.find(found => found.id === settings.pingRole);
  return role && !role.mentionable ? `⚠️ I can't ping ${roleMention(role.id)}. In Server Settings > Roles, turn on "Allow anyone to @mention this role" for it.` : "";
}

const rulesCount = (n: number) => plural(n, "rule");

export type CheckRow = { id: string; tone: "ok" | "fix" | "note"; text: string; page: string };

/** Role names in plain text: no Discord markup, markdown, control characters or bare Discord ids. */
function pageRole(roles: readonly GuildRole[], id: string): string {
  return (roles.find(role => role.id === id)?.name ?? "")
    .replace(/<[^>]*>|\b\d{15,}\b/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff*_`~\\#[\]()<>|]/g, "")
    .replace(/\s+/g, " ").trim() || "the selected role";
}

/** What works and what doesn't, most important first. */
export function checkRows(core: WelcomeCore, base: CardBase, server: ServerInfo, state: State, roles: readonly GuildRole[]): CheckRow[] {
  const { settings } = base;
  const channel = welcomeChannel(settings, server);
  const verifies = core.has("verification");
  const given = settings.autoRoles;
  const agreeRole = verifies ? null : settings.agreeRole;
  const copy = PAGE.check;
  const name = (id: string) => pageRole(roles, id);
  const seen = new Map<string, number>();
  const check = (id: string, text: string, page: string): CheckRow => {
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    // An agreeing role can also be a join role. Keep both old lines, with distinct row ids.
    return { id: n === 1 ? id : `${id}:${n}`, tone: text.startsWith("✅") ? "ok" : text.startsWith("⚠️") ? "fix" : "note", text, page };
  };
  return [
    check("joins", state.joins === "no" ? NO_JOINS : "✅ Joins reach me.", state.joins === "no" ? copy.noJoins : copy.joins),
    check("channel", !channel ? "⚠️ There's no welcome channel yet. Pick one below."
      : state.postProblem ? `⚠️ I can't post in ${channelMention(channel)}. Add me to that channel, or pick another one below.`
      : `✅ Welcomes go to ${channelMention(channel)}.`, !channel ? copy.noChannel : state.postProblem ? copy.channelProblem : copy.channel),
    check("verification", verifies && welcomeWhen(settings.when, true) === "verified" ? "✅ Verification lets people in, so I welcome them once they're verified." : "", copy.verification),
    check("when", !verifies && settings.when === "verified" ? "⚠️ Welcome them waits for verification, but this bot doesn't verify people. I welcome them as they join instead." : "", copy.when),
    check("system-channel", channel && channel === server.systemChannel ? `ℹ️ If Discord also posts its own join message in ${channelMention(channel)}, people get two welcomes. Turn off "Send a random welcome message" in Server Settings > Engagement. Keep the system channel itself, so boost messages still come.` : "", copy.systemChannel),
    check("join-roles", !given.length ? "ℹ️ New members don't get a role."
      : state.roleProblem && given.includes(state.roleProblem) ? `⚠️ I couldn't give ${roleMention(state.roleProblem)} last time. Move my role above it in Server Settings > Roles.`
      : `✅ New members get ${joinList(given.map(roleMention))}.`, !given.length ? copy.noJoinRoles
        : state.roleProblem && given.includes(state.roleProblem) ? fillTemplate(copy.roleProblem, { role: name(state.roleProblem) })
        : fillTemplate(copy.joinRoles, { roles: joinList(given.map(name)) })),
    ...staffSounding(roles, [...given, ...(agreeRole ? [agreeRole] : [])])
      .map(id => check(`staff-role:${id}`, `⚠️ ${roleMention(id)} sounds like a staff role, and everyone who ${given.includes(id) ? "joins" : "agrees to the rules"} gets it.`, fillTemplate(given.includes(id) ? copy.staffJoinRole : copy.staffAgreeRole, { role: name(id) }))),
    check("rules", !base.rules ? "ℹ️ No rules yet."
      : verifies ? `✅ ${rulesCount(base.rules)}. Members agree to them when they verify.`
      : agreeRole ? `✅ ${rulesCount(base.rules)}. Agreeing gives ${roleMention(agreeRole)}.` : `✅ ${rulesCount(base.rules)}.`,
      !base.rules ? copy.noRules : fillTemplate(verifies ? copy.verifiedRules : agreeRole ? copy.agreeRules : copy.rules, { rules: rulesCount(base.rules), role: agreeRole ? name(agreeRole) : "" })),
    check("menus", base.menus ? `✅ ${plural(base.menus, "role menu")}.` : "ℹ️ No role menus yet.", base.menus ? fillTemplate(copy.menus, { menus: plural(base.menus, "role menu") }) : copy.noMenus),
    check("start", state.start && !state.start.ok ? "⚠️ The Start here card is gone. Post it again." : "", copy.start),
    check("ping", ROLE_PINGS ? pingProblem(settings, roles) : "", fillTemplate(copy.ping, { role: name(settings.pingRole ?? "") })),
  ].filter(row => !!row.text);
}

function checklist(core: WelcomeCore, base: CardBase, server: ServerInfo, state: State, roles: readonly GuildRole[]): string[] {
  return checkRows(core, base, server, state, roles).map(row => row.text);
}

/** The setup panel: the preview, then the checklist and every control. */
export async function setupPanel(ctx: Ctx, core: WelcomeCore, guild: string, staff: Staff, notice = ""): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const state = await probeJoins(ctx, guild, await getState(ctx, guild));
  const roles = await ctx.discord.listRoles(guild);
  const base = await cardBase(ctx, guild, settings, server);
  const channel = welcomeChannel(settings, server);
  const face = { id: staff.id, name: staff.name, avatar: staff.avatar ?? null, hidden: false };
  const preview = singleCard(base, face, Math.max(server.members, state.count) + 1, { disabled: true }).message.layout[0];
  const notes = settings.guide.map((id, index) => `${index + 1}. ${channelMention(id)} ${base.notes[id]?.note ?? ""}`.trimEnd());
  const head = [
    `## 👋 Welcome setup${notice ? `\n> ${fitText(notice, 600)}` : ""}`, checklist(core, base, server, state, roles).join("\n"),
    notes.length ? `**Channel notes**\n${notes.join("\n")}` : "",
  ];
  const panel = box([
    text(head.filter(Boolean).join("\n\n")),
    { type: "row", components: [{ type: "channelSelect", customId: "welcome:su:channel", placeholder: "Where welcomes go", channelTypes: ["text", "announcement"], min: 0, max: 1, ...defaults(channel ? [channel] : []) }] },
    { type: "row", components: [{ type: "channelSelect", customId: "welcome:su:guide", placeholder: "Channels to point new members to", min: 0, max: 5, ...defaults(settings.guide) }] },
    { type: "row", components: [{ type: "roleSelect", customId: "welcome:su:roles", placeholder: "Roles everyone gets on joining", min: 0, max: 5, ...defaults(settings.autoRoles) }] },
    row(button("welcome:su:message", "✏️ Message", { modal: "welcome-message" }), button("welcome:su:notes", "📝 Channel notes", { modal: "welcome-notes" }), button("welcome:su:rules", "📜 Rules"), button("welcome:su:menus", "🎭 Role menus")),
    row(button("welcome:su:start", "📌 Post Start here card"), button("welcome:su:test", "📨 Send a test"), button("core:s:go:welcome:0", "⚙️ More settings")),
  ]);
  const top = text(channel ? `-# Preview. New members get this in ${channelMention(channel)}.` : "-# Preview. Nobody gets it yet. Pick a welcome channel below.");
  return { ephemeral: true, layout: [box([top, ...(preview?.type === "container" ? preview.components : [])]).layout[0]!, ...panel.layout] };
}

/** A change in the setup panel (`welcome:su:<action>`): saved at once; what to say over the panel drawn again. */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: WelcomeCore, action: string): Promise<string> {
  const guild = event.guild!;
  const values = event.values ?? [];
  if (action === "channel") return saveChannel(ctx, core, guild, values[0] ?? null);
  if (action === "guide") return saveGuideChannels(ctx, core, guild, values, event.resolved?.channels);
  if (action === "roles") return (await saveJoinRoles(ctx, core, guild, event.user.id, values, "autoRoles")).text;
  if (action === "message") return saveWords(ctx, core, guild, event.fields ?? {});
  if (action === "notes") return saveNotes(event, ctx, core);
  if (action === "start") return postStart(ctx, core, guild, event.channel);
  if (action === "test") return (await sendTest(ctx, core, guild, event.user)).text;
  return "";
}

/** The welcome channel, with the last posting problem cleared so it can be tried again. */
export async function saveChannel(ctx: Ctx, core: WelcomeCore, guild: string, channel: string | null): Promise<string> {
  await core.setSetting(guild, "channel", channel);
  await setState(ctx, guild, { postProblem: null });
  return channel ? `Saved. Welcomes go to ${channelMention(channel)} now.` : "Saved. Welcomes go to the server's system channel now.";
}

/** Check join roles against the acting member's role order and the roles this bot must not give. */
export async function saveJoinRoles(ctx: Ctx, core: WelcomeCore, guild: string, actor: string, picks: readonly string[], setting: "autoRoles" | "botRoles"): Promise<{ kept: string[]; said: string[]; text: string }> {
  const { kept, said } = await checkPicks(ctx, core, guild, actor, picks, "join");
  await core.setSetting(guild, setting, kept);
  if (setting === "autoRoles") {
    await setState(ctx, guild, { roleProblem: null });
    await core.problem(guild, "join-roles", null);
  }
  const saved = setting === "botRoles" ? "Saved."
    : kept.length ? `Saved. New members get ${joinList(kept.map(roleMention))}.` : "Saved. New members don't get a role.";
  return { kept, said, text: [saved, ...said].join(" ") };
}

/** Guide picks, their default notes and the posted Start here card. */
export async function saveGuideChannels(ctx: Ctx, core: WelcomeCore, guild: string, ids: readonly string[], resolved?: Record<string, { name: string }>, options: { refresh?: boolean } = {}): Promise<string> {
  await core.setSetting(guild, "guide", ids.slice(0, 5));
  await saveGuide(ctx, guild, ids, resolved);
  if (options.refresh !== false) await refreshStart(ctx, core, guild);
  return "Saved.";
}

/** A picture field's refusal; empty keeps the picture and "-" removes it. */
export function pictureProblem(link: string): string | null {
  const picture = link.trim();
  if (!picture || picture === "-") return null;
  if (isDiscordFile(picture)) return "Discord file links stop working after a day. Use a link from an image site.";
  return pictureUrl(picture) ? null : "That link doesn't look like a picture.";
}

/** Welcome words: empty keeps a field; "-" restores its default or removes the picture. */
export async function saveWords(ctx: Ctx, core: WelcomeCore, guild: string, words: { message?: string; start?: string; picture?: string }): Promise<string> {
  const message = (words.message ?? "").trim(), start = (words.start ?? "").trim(), picture = (words.picture ?? "").trim();
  const problem = pictureProblem(picture);
  if (problem) return problem;
  if (message) await core.setSetting(guild, "message", message === "-" ? SETTINGS.message.default : fitText(message, 1000));
  if (picture) await core.setSetting(guild, "picture", picture === "-" ? "" : picture);
  if (start) {
    await core.setSetting(guild, "startText", start === "-" ? SETTINGS.startText.default : fitText(start, 500));
    await refreshStart(ctx, core, guild);
  }
  return "Saved.";
}

/** The Channel notes form: note1… for the guide's channels in order. Empty keeps one, "-" clears it. */
async function saveNotes(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<string> {
  const notes = [1, 2, 3, 4, 5].map(index => {
    const typed = (event.fields?.[`note${index}`] ?? "").trim();
    return typed === "-" ? "" : typed || undefined;
  });
  return saveChannelNotes(ctx, core, event.guild!, notes);
}

/** Final text for each guide channel in order: undefined keeps it, empty clears it. */
export async function saveChannelNotes(ctx: Ctx, core: WelcomeCore, guild: string, values: ReadonlyArray<string | undefined>, options: { refresh?: boolean } = {}): Promise<string> {
  const { guide } = await core.settings(guild);
  if (!guide.length) return "Pick channels to point new members to first.";
  const notes = { ...(await getState(ctx, guild)).notes };
  guide.forEach((id, index) => {
    const typed = values[index];
    if (typed !== undefined) notes[id] = { name: notes[id]?.name ?? "", note: fitText(typed, 80) };
  });
  await setState(ctx, guild, { notes });
  if (options.refresh !== false) await refreshStart(ctx, core, guild);
  return "Saved.";
}

/** Send a test: the real card for the staff member in the welcome channel, deleted after a minute (a `delete` timer). */
export async function sendTest(ctx: Ctx, core: WelcomeCore, guild: string, staff: Staff): Promise<{ ok: boolean; text: string; channel?: string }> {
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const channel = welcomeChannel(settings, server);
  if (!channel) return { ok: false, text: "There's no welcome channel yet. Pick one below." };
  const face = { id: staff.id, name: staff.name, avatar: staff.avatar ?? null, hidden: false };
  const count = Math.max(server.members, (await getState(ctx, guild)).count) + 1;
  const posted = await core.post({ guild, channel, purpose: "welcome" }, singleCard(await cardBase(ctx, guild, settings, server), face, count, { test: true }).message);
  if (!posted.ok) {
    if (posted.problem !== "busy") await setState(ctx, guild, { postProblem: posted.text });
    return { ok: false, text: couldntPost("I couldn't send it.", posted) };
  }
  await setState(ctx, guild, { postProblem: null });
  await core.timers.set({ guild, kind: "delete", key: posted.id, when: 60_000, data: { channel } });
  return { ok: true, text: `Sent a test to ${channelMention(channel)}. It goes away in a minute.`, channel };
}

/**
 * What /settings and the dashboard page run after welcome's settings change (`changed`: the keys): the guide's notes, the
 * channel's post problem, join roles checked as setup checks them, and the Start here card drawn again.
 */
export async function welcomeSettingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: WelcomeCore, options: { redraw?: boolean } = {}): Promise<void> {
  const settings = await core.settings(guild);
  if (changed.includes("guide")) await saveGuide(ctx, guild, settings.guide);
  if (changed.includes("channel")) await setState(ctx, guild, { postProblem: null });
  // /settings' role pickers aren't checked as setup's are: a role there that would skip a gate comes out again.
  if (changed.includes("autoRoles") || changed.includes("agreeRole")) {
    const owner = (await ctx.discord.getServer(guild)).owner;
    const joining = await checkPicks(ctx, core, guild, owner, settings.autoRoles, "join");
    const agreeing = await checkPicks(ctx, core, guild, owner, settings.agreeRole ? [settings.agreeRole] : [], "agree");
    if (joining.kept.length < settings.autoRoles.length) await core.setSetting(guild, "autoRoles", joining.kept);
    if (settings.agreeRole && !agreeing.kept.length) await core.setSetting(guild, "agreeRole", null);
    const said = [...joining.said, ...agreeing.said];
    if (said.length) await core.problem(guild, "join-roles", said.join(" "));
  }
  // The dashboard saves notes and rules alongside settings, then asks for this one redraw. /settings never sends
  // those two state keys; the Discord notes and rules forms still refresh on their own, as before.
  if (options.redraw !== false && redrawsStart(changed)) await refreshStart(ctx, core, guild);
}

/** Whether a change to these keys changes what the Start here card shows. */
export function redrawsStart(changed: readonly string[]): boolean {
  return changed.some(key => key === "guide" || key === "startText" || key === "discordPage" || key === "accent" || key === "notes" || key === "rules");
}
