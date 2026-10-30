// The two-minute setup (`welcome setup`, Manage Server, private): a live preview of the welcome card as the staff
// member would get it, a checklist of what works and what doesn't (with the joins probe), pickers for the welcome
// channel, the guide and join roles, forms for the words, the rules and role menus, Post Start here card, Send a test,
// and core's /settings page for the rest. Every change saves at once and redraws the panel in place.
import type { Ctx, GuildRole, InteractionEvent, LayoutMessage, ServerInfo } from "camel-bots";
import { channelMention, fitText, joinList, plural, roleMention } from "../core/index.ts";
import { GUIDE_NOTES, ROLE_PINGS } from "./config.ts";
import { SETTINGS, type WelcomeCore, type WelcomeSettings } from "./settings.ts";
import { getState, setState, type State } from "./store.ts";
import { welcomeChannel } from "./batch.ts";
import { box, button, cardBase, defaults, isDiscordFile, pictureUrl, row, singleCard, text, type CardBase } from "./cards.ts";
import { checkPicks, staffSounding } from "./roles.ts";
import { welcomeWhen } from "./join.ts";
import { postStart, refreshStart } from "./start.ts";

const DAY = 86_400_000;
type Staff = { id: string; name: string; avatar?: string };

/** "Discord isn't telling me when people join…", for setup and /settings. */
export const NO_JOINS = "⚠️ Discord isn't telling me when people join right now, so I can't welcome them as they arrive. Until it does, I welcome people when they press I agree on the rules. Post the Start here card where new people land, and pin it.\n-# A bot with its own Discord app needs Server Members Intent. Its owner turns it on in the Discord Developer Portal, on the Bot page.";

/** Whether joins reach the bot: known from a join, else asked of Discord at most once a day (listMembers needs the intent). */
async function probeJoins(ctx: Ctx, guild: string, state: State): Promise<State> {
  if (state.joins === "yes" || Date.now() - state.joinsCheckedAt < DAY) return state;
  let joins: State["joins"] = "yes";
  try { await ctx.discord.listMembers(guild, { limit: 1 }); } catch { joins = "no"; }
  return setState(ctx, guild, { joins, joinsCheckedAt: Date.now() });
}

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

/** What works and what doesn't, most important first. */
function checklist(core: WelcomeCore, base: CardBase, server: ServerInfo, state: State, roles: readonly GuildRole[]): string[] {
  const { settings } = base;
  const channel = welcomeChannel(settings, server);
  const verifies = core.module("verification") !== null;
  const given = settings.autoRoles;
  const agreeRole = verifies ? null : settings.agreeRole;
  return [
    state.joins === "no" ? NO_JOINS : "✅ Joins reach me.",
    !channel ? "⚠️ There's no welcome channel yet. Pick one below."
      : state.postProblem ? `⚠️ I can't post in ${channelMention(channel)}. Add me to that channel, or pick another one below.`
      : `✅ Welcomes go to ${channelMention(channel)}.`,
    verifies && welcomeWhen(settings.when, true) === "verified" ? "✅ Verification lets people in, so I welcome them once they're verified." : "",
    !verifies && settings.when === "verified" ? "⚠️ Welcome them waits for verification, but this bot doesn't verify people. I welcome them as they join instead." : "",
    channel && channel === server.systemChannel ? `ℹ️ If Discord also posts its own join message in ${channelMention(channel)}, people get two welcomes. Turn off "Send a random welcome message" in Server Settings > Engagement. Keep the system channel itself, so boost messages still come.` : "",
    !given.length ? "ℹ️ New members don't get a role."
      : state.roleProblem && given.includes(state.roleProblem) ? `⚠️ I couldn't give ${roleMention(state.roleProblem)} last time. Move my role above it in Server Settings > Roles.`
      : `✅ New members get ${joinList(given.map(roleMention))}.`,
    ...staffSounding(roles, [...given, ...(agreeRole ? [agreeRole] : [])])
      .map(id => `⚠️ ${roleMention(id)} sounds like a staff role, and everyone who ${given.includes(id) ? "joins" : "agrees to the rules"} gets it.`),
    !base.rules ? "ℹ️ No rules yet."
      : verifies ? `✅ ${rulesCount(base.rules)}. Members agree to them when they verify.`
      : agreeRole ? `✅ ${rulesCount(base.rules)}. Agreeing gives ${roleMention(agreeRole)}.` : `✅ ${rulesCount(base.rules)}.`,
    base.menus ? `✅ ${plural(base.menus, "role menu")}.` : "ℹ️ No role menus yet.",
    state.start && !state.start.ok ? "⚠️ The Start here card is gone. Post it again." : "",
    ROLE_PINGS ? pingProblem(settings, roles) : "",
  ].filter(Boolean);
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
  if (action === "channel") {
    await core.setSetting(guild, "channel", values[0] ?? null);
    await setState(ctx, guild, { postProblem: null });
    return values[0] ? `Saved. Welcomes go to ${channelMention(values[0])} now.` : "Saved. Welcomes go to the server's system channel now.";
  }
  if (action === "guide") {
    await core.setSetting(guild, "guide", values.slice(0, 5));
    await saveGuide(ctx, guild, values, event.resolved?.channels);
    await refreshStart(ctx, core, guild);
    return "Saved.";
  }
  if (action === "roles") {
    const { kept, said } = await checkPicks(ctx, core, guild, event.user.id, values, "join");
    await core.setSetting(guild, "autoRoles", kept);
    await setState(ctx, guild, { roleProblem: null });
    await core.problem(guild, "join-roles", null);
    return [kept.length ? `Saved. New members get ${joinList(kept.map(roleMention))}.` : "Saved. New members don't get a role.", ...said].join(" ");
  }
  if (action === "message") return saveWords(event, ctx, core);
  if (action === "notes") return saveNotes(event, ctx, core);
  if (action === "start") return postStart(ctx, core, guild, event.channel);
  if (action === "test") return sendTest(ctx, core, guild, event.user);
  return "";
}

/** The Welcome words form: empty keeps a field; "-" puts the words back to the default, or removes the picture. */
async function saveWords(event: InteractionEvent, ctx: Ctx, core: WelcomeCore): Promise<string> {
  const guild = event.guild!;
  const field = (id: string) => (event.fields?.[id] ?? "").trim();
  const [message, start, picture] = [field("message"), field("start"), field("picture")];
  if (picture && picture !== "-" && isDiscordFile(picture)) return "Discord file links stop working after a day. Use a link from an image site.";
  if (picture && picture !== "-" && !pictureUrl(picture)) return "That link doesn't look like a picture.";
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
  const guild = event.guild!;
  const { guide } = await core.settings(guild);
  if (!guide.length) return "Pick channels to point new members to first.";
  const notes = { ...(await getState(ctx, guild)).notes };
  guide.forEach((id, index) => {
    const typed = (event.fields?.[`note${index + 1}`] ?? "").trim();
    if (typed) notes[id] = { name: notes[id]?.name ?? "", note: typed === "-" ? "" : fitText(typed, 80) };
  });
  await setState(ctx, guild, { notes });
  await refreshStart(ctx, core, guild);
  return "Saved.";
}

/** Send a test: the real card for the staff member in the welcome channel, deleted after a minute (a `test` timer). */
async function sendTest(ctx: Ctx, core: WelcomeCore, guild: string, staff: Staff): Promise<string> {
  const settings = await core.settings(guild);
  const server = await ctx.discord.getServer(guild);
  const channel = welcomeChannel(settings, server);
  if (!channel) return "There's no welcome channel yet. Pick one below.";
  const face = { id: staff.id, name: staff.name, avatar: staff.avatar ?? null, hidden: false };
  const count = Math.max(server.members, (await getState(ctx, guild)).count) + 1;
  const posted = await core.post({ guild, channel, purpose: "welcome" }, singleCard(await cardBase(ctx, guild, settings, server), face, count, { test: true }).message);
  if (!posted.ok) {
    if (posted.problem !== "busy") await setState(ctx, guild, { postProblem: posted.text });
    return `I couldn't send it. ${posted.text}`;
  }
  await setState(ctx, guild, { postProblem: null });
  await core.timers.set({ guild, kind: "test", key: posted.id, when: 60_000, data: { channel } });
  return `Sent a test to ${channelMention(channel)}. It goes away in a minute.`;
}
