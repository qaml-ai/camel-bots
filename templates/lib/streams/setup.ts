// `/stream setup`: staff's private card, and everything on it (add channels, remove one, where alerts go, who gets
// pinged, make a ping role, test alert, members' channels and their panel); and `/stream list`. The card's buttons sit
// only on a private reply to a Manage Server command, so only that person can press them. Each press edits the card
// in place and answers with a private line.
import type { CommandEvent, Ctx, InteractionEvent, LayoutMessage } from "camel-bots";
import { errorText, joinList, privately, type GeneralKey } from "../core/index.ts";
import { COOLDOWN, LIMITS, NOTIFY_ME, OTHERS_SHARE, PING_EVERYONE, TWITCH } from "./config.ts";
import type { SETTINGS, StreamsCore, StreamsSettings } from "./settings.ts";
import { counts, deleteRow, getRow, newRow, overShare, saveRow, serverRows, type Channel, type Platform } from "./store.ts";
import { stopHearing, systemChannel, twitchTrouble } from "./deliver.ts";
import { checkPingRole, joinRole, namesOf, readRoles, saveJoinRole } from "./pings.ts";
import { channelOfHandle, startWatching, syncWatch } from "./youtube.ts";
import { readLink, safe } from "./links.ts";
import { markTested } from "./history.ts";
import { listCard, liveAlert, panelCard, roleHazard, roleText, setupCard, where, type AlertView } from "./views.ts";

/** The setup card as it is now; opening it checks the ping role can be pinged. */
export async function setupView(ctx: Ctx, core: StreamsCore, guild: string): Promise<LayoutMessage> {
  const settings = await core.settings(guild);
  const roles = await readRoles(ctx, guild);
  if (settings.pingRole) await checkPingRole(ctx, core, guild, settings.pingRole, roles);
  // The role Notify me gives must stay one anyone may have: one staff gave permissions to later is never handed out, and
  // the card says why here.
  const made = await joinRole(ctx, guild);
  if (made && roles.length) await core.problem(guild, "notify-role", roleHazard(roles.find(role => role.id === made), namesOf(roles)));
  // The module's open problems, as /settings shows them (core keeps them; core has no read for them yet).
  const query = "select detail from core_problems where guild = ? and module = ? order by at desc limit 3";
  const sharedProblems = await ctx.shared.sql.query<{ detail: string }>(query, guild, core.id);
  const localProblems = core.storage === "server" ? await ctx.sql.query<{ detail: string }>(query, guild, core.id) : [];
  const problems = [...new Map([...localProblems, ...sharedProblems].map(row => [row.detail, row])).values()].slice(0, 3);
  return setupCard({
    rows: await serverRows(ctx, guild), channel: settings.channel, memberChannel: settings.memberChannel, pingRole: settings.pingRole,
    memberAdds: settings.memberAdds, problems: problems.map(problem => problem.detail), names: namesOf(roles), everyone: PING_EVERYONE,
    settingsCommand: "/settings", joinRole: made,
  });
}

type Click = (event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string) => Promise<string>;
const CLICKS: Record<string, Click> = {
  add: addChannels, test: testAlert, role: makeRole, members: toggleMembers, panel: postPanel,
  remove: (event, ctx, core, guild) => removeChannel(ctx, core, guild, event.values?.[0] ?? ""),
  where: async (event, ctx, core, guild) => {
    const channel = event.values?.[0] ?? null;
    await core.setSetting(guild, "channel", channel);
    return channel ? `Alerts go to ${where(channel)} now.` : "Alerts go to the server's system channel now.";
  },
  who: async (event, ctx, core, guild) => {
    const role = event.values?.[0] ?? null;
    await core.setSetting(guild, "pingRole", role);
    if (!role) {
      await core.problem(guild, "ping-role", null);
      return "Alerts ping nobody now.";
    }
    const warning = await checkPingRole(ctx, core, guild, role);
    return [`Alerts ping ${roleText(role, event.resolved?.roles?.[role]?.name)} now.`, warning ?? ""].filter(Boolean).join("\n");
  },
};

/** Whether whoever pressed may change the server's alerts: Manage Server or Administrator, as the command asked. */
const maySetUp = (event: InteractionEvent): boolean =>
  !!event.permissions?.some(permission => permission === "manageServer" || permission === "administrator");

/** A press on the setup card (or its Add channels form): the card edited in place, and a private line. */
export async function setupClick(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string, action: string): Promise<boolean> {
  const click = CLICKS[action];
  if (!click) return false;
  // The card is a private reply, so only its caller can press it; Discord's own permissions say so again for every press.
  if (!maySetUp(event)) {
    await ctx.reply(privately("Only someone with Manage Server can change stream alerts here."));
    return true;
  }
  const said = await click(event, ctx, core, guild);
  if (event.message) {
    const { ephemeral: _, ...fresh } = await setupView(ctx, core, guild);
    await ctx.discord.edit(event.message.id, fresh).catch(error => core.log(`couldn't refresh the setup card: ${errorText(error)}`));
  }
  await ctx.reply(privately(said));
  return true;
}

type Added = { twitch: string } | { text: string; stop?: true };
interface Form {
  guild: string; user: string; where: string | null; ping: string | null; settings: StreamsSettings; room: { left: number }; saved: number;
  /** A YouTube @name was looked up (the owner's YOUTUBE_KEY quota), which starts the server's wait. */
  looked: boolean;
}

export interface AddInput {
  guild: string; user: string; links: readonly string[]; where: string | null; ping: string | null; here: string | null;
  roleName?: (role: string) => string | undefined;
}

/** Add channels (form `streams-add`): a line per link, 10 at most, each with the form's channel and ping role. */
async function addChannels(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<string> {
  const links = (event.fields?.links ?? "").split("\n").map(line => line.trim()).filter(Boolean);
  return (await addMany(ctx, core, { guild, user: event.user.id, links, where: event.selected?.where?.[0] ?? null,
    ping: event.selected?.ping?.[0] ?? null, here: event.channel, roleName: role => event.resolved?.roles?.[role]?.name })).text;
}

/** The card and page add the same channels, and count every row saved. */
export async function addMany(ctx: Ctx, core: StreamsCore, input: AddInput): Promise<{ text: string; saved: number; looked: boolean }> {
  const { guild, links } = input, settings = await core.settings(guild);
  const form: Form = {
    guild, user: input.user, where: input.where, ping: input.ping, settings,
    room: { left: LIMITS.server - (await counts(ctx, guild)).server }, saved: 0, looked: false,
  };
  const destination = where(form.where ?? settings.channel ?? input.here);
  const twitch: string[] = [], lines: string[] = [];
  let handled = 0;
  for (const link of links) {
    if (handled >= LIMITS.perForm || core.timeLeft() < 3_000) break;
    handled++;
    const added = await addLink(ctx, core, form, link, destination);
    if ("twitch" in added) twitch.push(`**${added.twitch}**`);
    else if (!lines.includes(added.text)) lines.push(added.text);
    if ("stop" in added) break;
  }
  if (twitch.length) lines.unshift(`Following ${joinList(twitch)} on Twitch. I'll post in ${destination} when they go live.`);
  const followed = twitch.length > 0 || lines.some(line => line.startsWith("Following"));
  if (followed && form.ping) lines.push(`-# Their alerts ping ${roleText(form.ping, input.roleName?.(form.ping))}.`);
  if (followed && !settings.channel && !form.where && input.here) {
    await core.setSetting(guild, "channel", input.here);
    lines.push("-# Alerts go to this channel. Change it here with Where alerts go.");
  }
  if (handled < links.length) lines.push(`-# I added the first ${handled}. Add the rest in another form.`);
  return { text: lines.join("\n") || "Paste a Twitch or YouTube channel, one a line.", saved: form.saved, looked: form.looked };
}

async function addLink(ctx: Ctx, core: StreamsCore, form: Form, text: string, destination: string): Promise<Added> {
  const link = readLink(text);
  if ("bad" in link) return { text: `I can't read **${safe(link.bad, 80)}**. Paste a Twitch name or link, or a YouTube channel link.` };
  if (link.platform === "twitch" && !TWITCH) return { text: "Twitch alerts aren't available right now. YouTube channels work." };
  let key: string, name: string | null = null;
  if ("handle" in link) {
    // Each lookup spends the owner's YouTube quota: one form's are one press, and a server's next press waits.
    if (ctx.secrets.YOUTUBE_KEY && !form.looked) {
      if (await core.cooldown(form.guild, form.guild, "youtube-handle", COOLDOWN.handle)) return { text: "Wait a few seconds before adding more channels by @name." };
      form.looked = true;
    }
    let found;
    try { found = await channelOfHandle(ctx, link.handle); } catch (error) {
      // A refused or spent key is the owner's to replace; anything else is YouTube, and waiting helps.
      return { text: /YOUTUBE_KEY/.test(errorText(error))
        ? "The YouTube API key on this bot's page was refused. Its owner can save a new YOUTUBE_KEY, or paste the channel's ID here instead."
        : "YouTube didn't answer just now. Try again in a minute." };
    }
    if (found === undefined) {
      return { text: "For a YouTube @name, I need the channel's ID. On YouTube, open the channel and press **more** under its name. Then press **Share channel**, then **Copy channel ID**, and paste it here." };
    }
    if (!found) return { text: "I can't find that YouTube channel. Paste its link, like youtube.com/channel/UC…" };
    ({ id: key, name } = found);
  } else {
    key = link.key;
  }
  const platform: Platform = link.platform;
  const existing = await getRow(ctx, form.guild, platform, key);
  if (existing && existing.source !== "member" && existing.state !== "blocked") {
    const shown = safe(existing.name, 60);
    if (!form.where && !form.ping) return { text: `**${shown}** is already on the list.` };
    Object.assign(existing, { post_channel: form.where ?? existing.post_channel, ping_role: form.ping ?? existing.ping_role });
    await saveRow(ctx, existing);
    form.saved++;
    return { text: `**${shown}** is already on the list. I changed where it posts and who it pings.` };
  }
  if (form.room.left <= 0) return { text: `This server follows ${LIMITS.server} channels, the most it can. Remove one first.`, stop: true };
  const own = { source: "staff" as const, added_by: form.user, post_channel: form.where, ping_role: form.ping, shorts: form.settings.shorts ? 1 : 0 };
  if (existing) {
    // A member's channel (or one staff removed from a member) becomes one of the server's.
    const wasMember = existing.state !== "blocked";
    await saveRow(ctx, { ...existing, ...own, member_id: null, state: "on", skipped: null });
    form.saved++;
    form.room.left--;
    if (wasMember) return { text: `**${safe(existing.name, 60)}** was a member's channel. It's one of the server's channels now.` };
    return platform === "twitch" ? { twitch: safe(existing.name, 60) } : { text: `Following **${safe(existing.name, 60)}** on YouTube. New videos go to ${destination}, usually within 15 minutes.` };
  }
  if (await overShare(ctx, form.guild, platform)) {
    return { text: `This server follows ${OTHERS_SHARE[platform]} ${platform === "twitch" ? "Twitch" : "YouTube"} channels, the most the bot's owner allows here. Remove one first.` };
  }
  if (platform === "twitch") return addTwitch(ctx, form, key, own);
  const watched = await startWatching(ctx, key);
  if ("refused" in watched) return { text: watched.refused, ...(/the most camel allows/.test(watched.refused) ? { stop: true as const } : {}) };
  const shown = name ?? watched.name ?? await knownName(ctx, key) ?? key;
  await saveRow(ctx, newRow(form.guild, "youtube", key, { ...own, name: shown }));
  form.saved++;
  form.room.left--;
  await syncWatch(ctx, key);
  return { text: `Following **${safe(shown, 60)}** on YouTube. New videos go to ${destination}, usually within 15 minutes.` };
}

/** A YouTube channel's name as another server's row has it (the bot watches it already). */
async function knownName(ctx: Ctx, key: string): Promise<string | null> {
  const [row] = await ctx.shared.sql.query<{ name: string }>("select name from streams_channels where platform = 'youtube' and key = ? and name <> key limit 1", key);
  return row?.name ?? null;
}

async function addTwitch(ctx: Ctx, form: Form, login: string, own: Partial<Channel>): Promise<Added> {
  let channel;
  try { channel = await ctx.twitch.channel(login); } catch (error) { return { text: twitchTrouble(error) }; }
  if (!channel) return { text: `Twitch has no channel called **${safe(login, 25)}**. Check the spelling.` };
  try {
    await ctx.twitch.follow(channel.login);
  } catch (error) {
    const said = errorText(error);
    if (/a bot hears \d+ Twitch channels/.test(said)) return { text: "This bot follows 100 Twitch channels, the most camel allows. Remove one first.", stop: true };
    if (/person's bots hear/.test(said)) return { text: "Your bots follow 300 Twitch channels together, the most camel allows.", stop: true };
    if (/no Twitch channel/.test(said)) return { text: `Twitch has no channel called **${safe(login, 25)}**. Check the spelling.` };
    return { text: twitchTrouble(error) };
  }
  await saveRow(ctx, newRow(form.guild, "twitch", channel.login, { ...own, ext_id: channel.id, name: channel.name, url: channel.url, avatar: channel.avatar || null }));
  form.saved++;
  form.room.left--;
  return { twitch: safe(channel.name, 60) };
}

/** removeChannel's words for a channel that isn't listed (the page refuses with its own). */
export const NOT_LISTED = "That channel isn't on the list any more.";
/** Remove a channel… A member's stays blocked for that member and channel, until staff add it back. */
export async function removeChannel(ctx: Ctx, core: StreamsCore, guild: string, value: string): Promise<string> {
  const [platform, ...rest] = value.split(":");
  const key = rest.join(":");
  const row = platform === "twitch" || platform === "youtube" ? await getRow(ctx, guild, platform, key) : null;
  if (!row || row.state === "blocked") return NOT_LISTED;
  // A live alert of it is left as it is.
  await core.timers.cancel({ guild, kind: "refresh", key });
  let said: string;
  if (row.source === "member") {
    await saveRow(ctx, newRow(guild, "twitch", key, { source: "member", member_id: row.member_id, state: "blocked", added_by: row.added_by }));
    said = `Removed **${key}**. That member can't link it again unless you add it back.`;
  } else {
    await deleteRow(ctx, guild, row.platform, key);
    said = `Stopped following **${safe(row.name, 60)}**.`;
  }
  if (row.platform === "twitch") await stopHearing(ctx, key);
  else await syncWatch(ctx, key);
  return said;
}

/**
 * Make a ping role: @Stream pings, mentionable (only the bot pings it with PING_EVERYONE), set as the ping role. Its id is
 * kept: it is the one role 🔔 Notify me gives out, since a role staff pick may carry permissions.
 */
async function makeRole(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<string> {
  if (!NOTIFY_ME) return "Pick a role in Who gets pinged.";
  const result = await createPingRole(ctx, core, guild);
  return result.ok ? "Made @Stream pings. Members get it with 🔔 Notify me on each alert. Tip: add it to your server's Onboarding questions too."
    : `I couldn't make the role. ${result.error}`;
}

export async function createPingRole(ctx: Ctx, core: StreamsCore, guild: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  let role;
  try { role = await ctx.discord.createRole({ guild, name: "Stream pings", mentionable: !PING_EVERYONE }); } catch (error) { return { ok: false, error: errorText(error) }; }
  await saveJoinRole(ctx, guild, role.id);
  await core.setSetting(guild, "pingRole", role.id);
  await core.problem(guild, "ping-role", null);
  await core.problem(guild, "notify-role", null);
  return { ok: true, id: role.id };
}

export interface TestPost { to: "alerts" | "members"; channel: string | null; ok: boolean; problem?: string; text?: string }
export interface TestResult { posts: TestPost[]; role: { id: string; warning: string | null; deleted: boolean; name?: string } | null }

/** Test alert: a sample in the alerts channel (and the members' one), pinging nobody, and what works, privately. */
async function testAlert(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<string> {
  const result = await runTest(ctx, core, guild);
  const lines = result.posts.map(post => !post.channel ? "❌ There's no alerts channel yet. Pick one in Where alerts go."
    : post.ok ? `✅ I posted a test in ${where(post.channel)}.` : `❌ I couldn't post in ${where(post.channel)}. ${post.text}`);
  const role = result.role;
  if (role) lines.push(role.warning ?? `✅ ${roleText(role.id, role.name)} can be pinged.`);
  else if (!PING_EVERYONE) lines.push(`-# No ping role, so nobody is pinged.${NOTIFY_ME ? " Press **Make a ping role** to add one." : ""}`);
  return lines.join("\n");
}

export async function runTest(ctx: Ctx, core: StreamsCore, guild: string): Promise<TestResult> {
  const settings = await core.settings(guild);
  const first = (await serverRows(ctx, guild)).find(row => row.platform === "twitch" && row.source !== "member" && row.state === "on");
  // 🔔 Notify me on the test only for the role it may give (the one Make a ping role made).
  const made = await joinRole(ctx, guild);
  const notify = made !== null && made === settings.pingRole ? made : null;
  const view: AlertView = {
    line: `-# 🧪 A test from /${core.command("setup")}. Nobody was pinged.`, name: first ? safe(first.name, 60) : "Your channel", url: first?.url ?? "https://www.twitch.tv",
    avatar: first?.avatar ?? null, title: "This is a test alert", game: "Just Chatting", preview: null, startedAt: Date.now(), backAt: null,
    notifyRole: notify,
  };
  const { alerts, members } = await testChannels(ctx, guild, settings);
  // Members' alerts post in the alerts channel when they have none of their own: one test there proves both.
  const shared = TWITCH && settings.memberAdds && !members ? ["member-live", "member-test"] : [];
  const posts = [await testPost(ctx, core, guild, alerts, view, ["live", ...shared], "alerts")];
  if (members) posts.push(await testPost(ctx, core, guild, members, { ...view, notifyRole: null }, ["member-live"], "members"));
  // Each channel's test has its own purpose, so core counts their refusals apart: one's success clears only its own.
  const good = posts.flatMap(post => (post.ok && post.channel ? [post.channel] : []));
  if (good.length) await markTested(ctx, guild, good, Date.now());
  const role = settings.pingRole;
  if (!role) return { posts, role: null };
  const roles = await readRoles(ctx, guild), name = namesOf(roles).get(role), warning = await checkPingRole(ctx, core, guild, role, roles);
  return { posts, role: { id: role, warning, deleted: warning !== null && !roles.some(entry => entry.id === role), ...(name ? { name } : {}) } };
}

/** Where Test alert posts: the alerts channel (the system channel without one), and the members' own when they have one. */
export async function testChannels(ctx: Ctx, guild: string, settings: StreamsSettings): Promise<{ alerts: string | null; members: string | null }> {
  const alerts = settings.channel ?? await systemChannel(ctx, guild), members = settings.memberChannel;
  return { alerts, members: TWITCH && settings.memberAdds && members && members !== alerts ? members : null };
}
async function testPost(ctx: Ctx, core: StreamsCore, guild: string, channel: string | null, view: AlertView, purposes: string[], to: TestPost["to"]): Promise<TestPost> {
  if (!channel) return { to, channel, ok: false, problem: "no_channel" };
  const posted = await core.post({ guild, channel, purpose: to === "members" ? "member-test" : "test" }, liveAlert(view));
  if (!posted.ok) return { to, channel, ok: false, problem: posted.problem, text: posted.text };
  // It works there now: an alert's old refusal in this channel is cleared. One about another channel (a channel's own)
  // stays, as the test didn't post there.
  const problems = await core.problems(guild);
  for (const purpose of purposes) {
    const old = problems.find(problem => problem.purpose === purpose);
    if (old && (!old.channel || old.channel === channel)) await core.problem(guild, purpose, null);
  }
  return { to, channel, ok: true };
}

/** After /settings or the page's settings change: the ping role checked, and the Shorts watches (bot-wide) set right. */
export async function onSettingsChanged(guild: string, changed: ReadonlyArray<Extract<keyof typeof SETTINGS, string> | GeneralKey>, ctx: Ctx, core: StreamsCore): Promise<void> {
  const settings = await core.settings(guild);
  if (changed.includes("pingRole")) {
    if (settings.pingRole) await checkPingRole(ctx, core, guild, settings.pingRole);
    else await core.problem(guild, "ping-role", null);
  }
  if (changed.includes("shorts")) {
    // Shorts are watched bot-wide while any server following the channel wants them.
    await ctx.shared.sql.exec("update streams_channels set shorts = ? where guild_id = ? and platform = 'youtube'", settings.shorts ? 1 : 0, guild);
    for (const row of (await serverRows(ctx, guild)).filter(found => found.platform === "youtube")) await syncWatch(ctx, row.key);
  }
}

async function toggleMembers(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<string> {
  const settings = await core.settings(guild);
  await core.setSetting(guild, "memberAdds", !settings.memberAdds);
  if (settings.memberAdds) return "Members can't link their own channels now.";
  return `Members can now link their own Twitch channel from the panel. Press **Post the panel** in the channel where it should be. Their alerts go to ${where(settings.memberChannel ?? settings.channel, "the alerts channel")}.`;
}

async function postPanel(event: InteractionEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<string> {
  const settings = await core.settings(guild);
  const posted = await core.post({ guild, channel: event.channel, purpose: "panel" }, panelCard(where(settings.memberChannel ?? settings.channel, "the alerts channel")));
  return posted.ok ? "Posted. Pin it so people find it." : `❌ I couldn't post here. ${posted.text}`;
}

/** `/stream list`: public, from the table alone (no Twitch read), 10 s apart for each member. */
export async function listCommand(event: CommandEvent, ctx: Ctx, core: StreamsCore, guild: string): Promise<void> {
  if (await core.cooldown(guild, event.user.id, "list", COOLDOWN.list)) return void await ctx.reply(privately("You just asked. Try again in a few seconds."));
  const settings = await core.settings(guild);
  // Only the role Make a ping role made is offered with Notify me; a role staff picked has no button (they give it out).
  const made = await joinRole(ctx, guild);
  const notify = made !== null && made === settings.pingRole ? made : null;
  await ctx.reply(listCard(await serverRows(ctx, guild), TWITCH && settings.memberAdds, notify, `/${core.command("setup")}`));
}
