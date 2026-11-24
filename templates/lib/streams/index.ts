// Stream alerts: posts when a Twitch channel goes live (and turns the alert into "was live" with the replay at the end)
// and when a YouTube channel posts a new video, pinging a role members give themselves with 🔔 Notify me. Staff add
// channels from /stream setup; members may link their own Twitch channel. No message handler: chat costs it nothing.
// README.md says what to change where.
import type { Command, Modal } from "camel-bots";
import { defineModule, errorText, idParts, privately } from "../core/index.ts";
import { BLOCK_MS, FEATURED, LIMITS, NOTIFY_ME, PING_EVERYONE, TWITCH } from "./config.ts";
import { MEMBER_KEYS, SETTINGS } from "./settings.ts";
import { MIGRATIONS, channelPingRoles, counts, noteOwn, serverRows } from "./store.ts";
import { inServer, rowNow, seedFeatured, type Payload } from "./deliver.ts";
import { dailyTwitch, goLive, goOffline, liveSafetyNet, onTwitch, refreshAlert } from "./live.ts";
import { dailyFeeds, onFeed, postVideo, sweepLeftServers } from "./youtube.ts";
import { checkPingRole, notifyClick, roleJob } from "./pings.ts";
import { cancelProof, checkProof, linkCard, linkForm, unlink } from "./members.ts";
import { listCommand, onSettingsChanged, setupClick, setupView } from "./setup.ts";
import { feedUrl } from "./links.ts";
import { pruneLog } from "./history.ts";
import { dashboardUi } from "./dashboard.ts";

const COMMANDS: Command[] = [
  { name: "setup", group: "stream", description: "Set up stream alerts", requires: ["manageServer"], ephemeral: true },
  { name: "list", group: "stream", description: "Who's live now, and the channels followed" },
];

const MODALS: Record<string, Modal> = {
  "streams-add": {
    title: "Add channels", fields: [
      { id: "links", label: "Twitch or YouTube channels", style: "paragraph", max: 1_500, placeholder: "twitch.tv/sam\nyoutube.com/channel/UC…", description: "One a line, up to 10. A Twitch name works too. For YouTube, the channel's link or ID." },
      { id: "where", type: "channelSelect", label: "Post their alerts in", description: "Leave empty for the alerts channel.", required: false, channelTypes: ["text", "announcement"] },
      { id: "ping", type: "roleSelect", label: "Ping for these", description: "Leave empty for the server's ping role.", required: false },
    ],
  },
  ...(TWITCH ? { "streams-link": { title: "Your Twitch channel", fields: [{ id: "link", label: "Your Twitch channel", style: "short" as const, max: 100, placeholder: "twitch.tv/yourname" }] } } : {}),
};

const featured = (platform: "twitch" | "youtube") => FEATURED.filter(entry => entry.platform === platform).map(entry => entry.id);

export default defineModule({
  id: "streams",
  title: "Stream alerts",
  description: "Posts when a Twitch channel goes live or a YouTube channel posts a video.",
  migrations: MIGRATIONS,
  sharedMigrations: MIGRATIONS,
  sharedSettings: true,
  settings: SETTINGS,
  ui: dashboardUi,
  // No `mentionRoles`: an alert names the one role it may ping (`pingRoles`), which reaches a persona too while the
  // role is mentionable. `roles`: Notify me and Make a ping role. Twitch hears go-lives and their ends; FEATURED's
  // YouTube channels are the manifest's feeds (the rest are watched from code).
  manifest: {
    commands: COMMANDS, modals: MODALS,
    ...(NOTIFY_ME ? { roles: true } : {}), ...(PING_EVERYONE ? { mentionEveryone: true } : {}),
    ...(TWITCH ? { twitch: { channels: featured("twitch").map(login => login.toLowerCase()), events: ["online" as const, "offline" as const] } } : {}),
    ...(featured("youtube").length ? { feeds: featured("youtube").map(id => ({ url: feedUrl(id, "uploads") })) } : {}),
  },

  async command(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return ctx.reply(privately("Use this in a server."));
    await noteOwn(ctx, guild);
    await seedFeatured(ctx, guild);
    if (event.name === "setup") return ctx.reply(await setupView(ctx, core, guild));
    if (event.name === "list") return listCommand(event, ctx, core, guild);
  },

  async interaction(event, ctx, core) {
    const guild = event.guild;
    if (!guild) return;
    await noteOwn(ctx, guild);
    await seedFeatured(ctx, guild);
    const [action = "", detail = ""] = idParts(event.customId);
    if (action === "ping") return notifyClick(event, ctx, core, guild, detail);
    if (action === "link") return linkCard(event, ctx, core, guild);
    if (action === "linkform") return linkForm(event, ctx, core, guild);
    if (action === "proof") return detail === "no" ? cancelProof(event, ctx, guild) : checkProof(event, ctx, core, guild);
    if (action === "unlink") return unlink(event, ctx, guild);
    if (!(await setupClick(event, ctx, core, guild, action))) await ctx.reply(privately("This button isn't used any more."));
  },

  ...(TWITCH ? { twitch: onTwitch } : {}),
  feed: onFeed,

  async timer(timer, ctx, core) {
    if (timer.kind === "refresh") return refreshAlert(timer, ctx, core);
    if (timer.kind !== "fan") return;
    // The rest of a fan-out (or a retry): this server's row as it is now.
    const payload = timer.data as unknown as Payload;
    const row = await rowNow(ctx, timer.guild, payload);
    if (!row) return;
    await inServer(ctx, core, timer.guild, payload, () => (
      payload.action === "online" ? goLive(ctx, core, row, payload)
        : payload.action === "offline" ? goOffline(ctx, core, row, payload.at, payload.replay)
        : postVideo(ctx, core, row, payload.video)
    ));
  },

  async job(job, ctx) {
    if (job.kind === "role") await roleJob(job, ctx);
  },

  async sweep(sweep, ctx, core) {
    // The daily work is bot-wide, all in the shared store: once a day, in the shared sweep (a one-database bot's only
    // sweep), never again in each server's under per-server storage.
    const daily = sweep.daily && ctx.shared.sql === ctx.sql;
    if (daily) {
      await ctx.shared.sql.exec("delete from streams_channels where state = 'blocked' and added_at < ?", Date.now() - BLOCK_MS);
      try { await sweepLeftServers(ctx, core); }
      catch (error) { console.warn(`[streams] couldn't check the servers: ${errorText(error)}`); }
    }
    // On the daily sweep the net leaves 450 calls and 8 seconds for the daily repairs below.
    if (TWITCH) await liveSafetyNet(ctx, core, daily ? { calls: 450, ms: 8_000 } : undefined);
    if (!daily) return;
    // A code's kv row is one delete each: a pile started by a raid waits for the next day rather than eat the sweep.
    for (const { key, value } of await ctx.shared.kv.list<{ at?: number }>("streams:proof:")) {
      if (core.callsLeft() < 300) break;
      if (Date.now() - (value.at ?? 0) > 86_400_000) await ctx.shared.kv.delete(key);
    }
    if (TWITCH) await dailyTwitch(ctx, core);
    await dailyFeeds(ctx, core);
    // The history log's cut: last and on its own, so a failure here undoes only the cut.
    try { await ctx.shared.sql.transaction(() => pruneLog(ctx, Date.now())); }
    catch (error) { core.log(`couldn't cut the history log: ${errorText(error)}`); }
  },

  // The four member settings hide while members can't link their own channels.
  async hidden(guild, ctx, core) {
    return TWITCH && (await core.settings(guild)).memberAdds ? [] : [...MEMBER_KEYS, ...(TWITCH ? [] : ["memberAdds" as const])];
  },

  settingsChanged: onSettingsChanged,

  async recheck(guild, purpose, ctx, core) {
    if (purpose === "notify-role") return "🔔 Notify me gives only a role made with Make a ping role, and never one with permissions.";
    if (purpose !== "ping-role") return "I'll try again at the next alert.";
    const role = (await core.settings(guild)).pingRole;
    return (role && await checkPingRole(ctx, core, guild, role)) || "✅ The ping role can be pinged.";
  },

  async panelText(guild, ctx, core) {
    const { server, members } = await counts(ctx, guild);
    return `**Channels**: ${server} of ${LIMITS.server}${members ? `, and ${members} members' channels` : ""}. Add or remove them with \`/${core.command("setup")}\`.`;
  },

  // What other modules read (core.module("streams")): welcome's 🔔 Pings preset may offer the ping roles.
  api: (ctx, core) => ({
    pingRoles: async (guild: string) => {
      const role = (await core.settings(guild)).pingRole;
      return [...new Set([...(role ? [role] : []), ...await channelPingRoles(ctx, guild)])];
    },
    liveNow: async (guild: string) => (await serverRows(ctx, guild)).filter(row => row.live && row.state === "on").map(row => ({
      name: row.name, platform: row.platform, url: row.url, title: row.title, game: row.game, startedAt: row.started_at ?? 0, member: row.member_id,
    })),
  }),
});
