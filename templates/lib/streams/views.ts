// What stream alerts look like: the live alert and its ended card, the new video post, the setup card, /stream list,
// the members' panel and their private cards. Change the look and the words here. Role mentions go only in an alert's
// first line, the one meant to ping (and edits never ping); everywhere else roles are named in words.
import type { Button, GuildRole, LayoutComponent, LayoutContainer, LayoutMessage, Row } from "camel-bots";
import { card, channelMention, fitText, timestamp } from "../core/index.ts";
import { COLORS, LIMITS, NOTIFY_ME, TWITCH } from "./config.ts";
import type { Channel } from "./store.ts";
import { lengthText, safe } from "./links.ts";

type InContainer = Exclude<LayoutComponent, LayoutContainer>;

/** An alert as it shows: `line` is its first text (the only place a ping can be), the rest the card under it. */
export interface AlertView {
  line: string; name: string; url: string; avatar: string | null; title: string | null; game: string | null;
  /** The stream's picture (1280x720), when there is one yet. */
  preview: string | null;
  startedAt: number; backAt: number | null;
  /** The role 🔔 Notify me gives: the alert's ping role, when it has one. */
  notifyRole: string | null;
  /** The roles this message may ping, its line's mention among them: only on the post that pings (never an edit, a test). */
  pingRoles?: string[];
}
export interface Replay { url: string; thumbnail: string; seconds: number }

const link = (label: string, url: string): Button => ({ type: "button", style: "link", label, url });

export function notifyButton(role: string): Button {
  return { type: "button", customId: `streams:ping:${role}`, label: "Notify me", emoji: "🔔", style: "secondary" };
}

/** The card under an alert: a section (heading, title, game) with the channel's picture, or the link beside it. */
function alertCard(view: AlertView, color: number, heading: string, detail: string | null, picture: string | null, footer: string, linkButton: Button): LayoutContainer {
  const texts = [heading, view.title ? `**${view.title}**` : "", detail ?? ""].filter(Boolean);
  const buttons = [...(view.avatar ? [linkButton] : []), ...(NOTIFY_ME && view.notifyRole ? [notifyButton(view.notifyRole)] : [])];
  const components: InContainer[] = [{ type: "section", text: texts, accessory: view.avatar ? { type: "thumbnail", url: view.avatar } : linkButton }];
  if (picture) components.push({ type: "gallery", items: [{ url: picture, description: fitText(`${view.name}'s stream`, 200) }] });
  components.push({ type: "text", content: footer });
  if (buttons.length) components.push({ type: "row", components: buttons });
  return { type: "container", accentColor: color, components };
}

export function liveAlert(view: AlertView): LayoutMessage {
  const started = view.backAt
    ? `-# Back live ${timestamp(view.backAt)} after a short break · Started ${timestamp(view.startedAt)}`
    : `-# Started ${timestamp(view.startedAt)}`;
  const container = alertCard(view, COLORS.twitch, `### 🔴 [${view.name}](${view.url}) is live`, view.game ? `🎮 ${view.game}` : null, view.preview, started, link("Watch on Twitch", view.url));
  return { layout: [{ type: "text", content: view.line }, container], ...(view.pingRoles?.length ? { pingRoles: view.pingRoles } : {}) };
}

export function endedAlert(view: AlertView, endedAt: number, replay: Replay | null): LayoutMessage {
  const ran = lengthText(replay && !view.backAt ? replay.seconds * 1000 : endedAt - view.startedAt);
  const detail = `${view.game ? `🎮 ${view.game} · ` : ""}⏱️ ${ran}`;
  const footer = `-# Streamed ${timestamp(view.startedAt, "f")} to ${timestamp(endedAt, "t")}`;
  const button = replay ? link("Watch the replay", replay.url) : link("Visit the channel", view.url);
  const container = alertCard(view, COLORS.ended, `### ⚫ [${view.name}](${view.url}) was live`, detail, replay?.thumbnail || null, footer, button);
  return { layout: [{ type: "text", content: view.line }, container] };
}

/** A new video: a plain message, so Discord shows its own player under the link. */
export function videoPost(line: string, url: string, notifyRole: string | null, pingRoles: string[] = []) {
  const content = line.includes(url) ? line : `${line.trim()}\n${url}`;
  return { content, ...(pingRoles.length ? { pingRoles } : {}), ...(NOTIFY_ME && notifyRole ? { components: [{ type: "row" as const, components: [notifyButton(notifyRole)] }] } : {}) };
}

export function moreVideos(count: number, name: string, id: string): string {
  return `…and ${count} more new video${count === 1 ? "" : "s"} from **${name}**: <https://www.youtube.com/channel/${id}/videos>`;
}

/** A role named in words ("@Stream pings"); a mention only where its name isn't known (private answers, which never ping). */
export function roleText(role: string, name: string | undefined): string {
  return name ? `@${safe(name, 100)}` : `<@&${role}>`;
}

export function notMentionable(role: string, names: ReadonlyMap<string, string>): string {
  const name = safe(names.get(role) ?? "the role", 100);
  return `⚠️ @${name} can't be pinged by bots. In Server Settings → Roles → ${name}, turn on **Allow anyone to @mention this role**.`;
}

/**
 * Why 🔔 Notify me won't give a role out: it carries permissions (a subscriber, member or moderator role), or it is a
 * bot's or an integration's. Null for a role anyone may have (the one Make a ping role makes).
 */
export function roleHazard(role: GuildRole | undefined, names: ReadonlyMap<string, string>): string | null {
  if (!role || (!role.managed && !role.permissions.length)) return null;
  const name = safe(role.name || (names.get(role.id) ?? "the role"), 100);
  return role.managed
    ? `⚠️ @${name} is a bot's or an integration's role, so 🔔 Notify me can't give it out. Press **Make a ping role** for one members can join.`
    : `⚠️ @${name} carries permissions, so 🔔 Notify me can't give it out. Press **Make a ping role** for a role members can join.`;
}

/** Where alerts go, in words. */
export const where = (channel: string | null, empty = "the server's system channel") => (channel ? channelMention(channel) : empty);

export interface SetupView {
  rows: Channel[]; channel: string | null; memberChannel: string | null; pingRole: string | null; memberAdds: boolean;
  problems: string[]; names: ReadonlyMap<string, string>; everyone: boolean; settingsCommand: string;
  /** The role Make a ping role made here, when it did: the only one 🔔 Notify me gives. */
  joinRole: string | null;
}

/** `/stream setup`'s private card. Each press edits it in place. */
export function setupCard(view: SetupView): LayoutMessage {
  const ping = view.pingRole ? `They ping ${roleText(view.pingRole, view.names.get(view.pingRole))}.` : view.everyone ? "They ping @everyone." : "They ping nobody.";
  // A role staff picked themselves is pinged, and no alert carries 🔔 Notify me on it: only the bot may hand a role out.
  const join = view.pingRole && view.pingRole !== view.joinRole
    ? "Members can't add that role themselves: press **Make a ping role** to give them one they can." : "";
  const members = !TWITCH ? "" : view.memberAdds
    ? `Members can link their own Twitch channel. Their alerts go to ${where(view.memberChannel ?? view.channel, "the alerts channel")}.`
    : "Members can't link their own channels.";
  const own = view.rows.filter(row => row.source !== "member" && row.state !== "blocked");
  const theirs = view.rows.filter(row => row.source === "member" && row.state !== "blocked");
  const lines = own.map(row => channelLine(row, view.names));
  if (theirs.length) lines.push(`🎥 ${theirs.length} members' channel${theirs.length === 1 ? "" : "s"}`);
  const removable = [...own, ...theirs, ...view.rows.filter(row => row.state === "blocked")].slice(0, 25);
  const rows: Row[] = [
    { type: "row", components: [
      { type: "button", customId: "streams:add", label: "Add channels", style: "primary", modal: "streams-add" },
      { type: "button", customId: "streams:test", label: "Test alert", style: "secondary" },
      ...(NOTIFY_ME && (!view.pingRole || view.pingRole !== view.joinRole) ? [{ type: "button" as const, customId: "streams:role", label: "Make a ping role", style: "secondary" as const }] : []),
    ] },
  ];
  if (removable.length) {
    rows.push({ type: "row", components: [{
      type: "select", customId: "streams:remove", placeholder: "Remove a channel…",
      options: removable.map(row => ({
        label: fitText(row.name || row.key, 100), value: `${row.platform}:${row.key}`,
        description: row.source === "member" ? (row.state === "blocked" ? "member · removed" : "member") : row.platform === "twitch" ? `twitch.tv/${row.key}` : "YouTube",
      })),
    }] });
  }
  rows.push({ type: "row", components: [{ type: "channelSelect", customId: "streams:where", placeholder: "Where alerts go", channelTypes: ["text", "announcement"], ...(view.channel ? { defaults: [view.channel] } : {}) }] });
  rows.push({ type: "row", components: [{ type: "roleSelect", customId: "streams:who", placeholder: "Who gets pinged", min: 0, max: 1, ...(view.pingRole ? { defaults: [view.pingRole] } : {}) }] });
  if (TWITCH) {
    rows.push({ type: "row", components: [
      { type: "button", customId: "streams:members", label: `Members link their own: ${view.memberAdds ? "On" : "Off"}`, style: "secondary" },
      ...(view.memberAdds ? [{ type: "button" as const, customId: "streams:panel", label: "Post the panel", style: "secondary" as const }] : []),
    ] });
  }
  return card({
    title: "📺 Stream alerts", color: COLORS.twitch, ephemeral: true, rows,
    text: [
      [`Alerts go to ${where(view.channel)}. ${ping}`, join, members, ...view.problems.slice(0, 3).map(problem => `⚠️ ${problem}`)].filter(Boolean).join("\n"),
      [`**Channels** (${own.length} of ${LIMITS.server})`, ...(lines.length ? lines : ["No channels yet. Press **Add channels**."])].join("\n"),
    ],
    footer: `Wording, Shorts and members' settings are in ${view.settingsCommand} → Stream alerts.`,
  });
}

function channelLine(row: Channel, names: ReadonlyMap<string, string>): string {
  const name = safe(row.name || row.key, 60);
  if (row.state === "gone") return `⚠️ **${name}** · Twitch can't find this channel. Did they change their name?`;
  const parts = [row.platform === "twitch" ? `🟣 **${name}** · twitch.tv/${row.key}` : `🔴 **${name}** · YouTube`];
  if (row.live) parts.push("🔴 live");
  if (row.post_channel) parts.push(channelMention(row.post_channel));
  if (row.ping_role) parts.push(`pings ${roleText(row.ping_role, names.get(row.ping_role))}`);
  return parts.join(" · ");
}

/** `/stream list`: who is live, and the channels followed. Public: it names no role. */
export function listCard(rows: Channel[], memberAdds: boolean, notifyRole: string | null, setupCommand: string): LayoutMessage {
  const shown = rows.filter(row => row.state === "on" && (row.source !== "member" || memberAdds));
  if (!shown.length) return card({ text: `No channels yet. Staff add them with ${setupCommand}.` });
  const live = shown.filter(row => row.live).slice(0, 15)
    .map(row => `**[${safe(row.name, 60)}](${row.url})**${row.game ? ` · ${safe(row.game, 60)}` : ""} · since ${timestamp(row.started_at ?? Date.now())}`);
  const names = (platform: string) => shown.filter(row => row.platform === platform && row.source !== "member").map(row => safe(row.name, 60));
  const members = shown.filter(row => row.source === "member").length;
  const channels = [
    names("twitch").length ? `🟣 Twitch: ${upTo(names("twitch"), 1_400)}` : "",
    names("youtube").length ? `🔴 YouTube: ${upTo(names("youtube"), 1_400)}` : "",
    memberAdds && members ? `🎥 Members' channels: ${members}` : "",
  ].filter(Boolean);
  return card({
    color: COLORS.twitch,
    text: [`## 🔴 Live now\n${live.length ? live.join("\n") : "Nobody is live right now."}`, `## 📺 Channels\n${channels.join("\n")}`],
    rows: NOTIFY_ME && notifyRole ? [{ type: "row", components: [notifyButton(notifyRole)] }] : [],
  });
}

/** Names joined until `max` characters, then "…and 12 more". */
function upTo(names: string[], max: number): string {
  let shown = 0, length = 0;
  while (shown < names.length && length + names[shown]!.length + 2 <= max) length += names[shown++]!.length + 2;
  return shown === names.length ? names.join(", ") : `${names.slice(0, shown).join(", ")} …and ${names.length - shown} more`;
}

/** The members' panel, posted by staff. */
export function panelCard(destination: string): LayoutMessage {
  return card({
    title: "🎥 Share your streams", color: COLORS.twitch,
    text: `Stream on Twitch? Link your channel, and I'll post in ${destination} when you go live.`,
    rows: [{ type: "row", components: [{ type: "button", customId: "streams:link", label: "Link my channel", style: "primary" }] }],
  });
}

const formButton = (label: string): Button => ({ type: "button", customId: "streams:linkform", label, style: "primary", modal: "streams-link" });

/** A member's private card from the panel: link a channel, or the one they linked. */
export function memberCard(row: Channel | null, destination: string, topic: string): LayoutMessage {
  if (!row) {
    return card({ ephemeral: true, color: COLORS.twitch, text: `Link your Twitch channel, and I'll post in ${destination} when you go live.`, rows: [{ type: "row", components: [formButton("Link my channel")] }] });
  }
  const why = row.skipped === "unsafe" ? "Its title or name looked against the rules here."
    : row.skipped === "topic" ? `It didn't seem to be about ${safe(topic, 200)}.`
    : row.skipped === "mature" ? "Twitch marks it for mature audiences, and this server doesn't post those."
    : row.skipped === "role" ? "You don't have the role this server needs for it." : "";
  return card({
    ephemeral: true, color: COLORS.twitch,
    text: [`**twitch.tv/${row.key}** is linked to you here. I post in ${destination} when you go live.`, why ? `-# Your last stream wasn't posted. ${why}` : ""],
    rows: [{ type: "row", components: [formButton("Change it"), { type: "button", customId: "streams:unlink", label: "Remove it", style: "danger" }] }],
  });
}

/** The bio code to prove a channel is theirs. */
export function proofCard(code: string): LayoutMessage {
  return card({
    ephemeral: true, color: COLORS.twitch,
    text: [
      "One more step, to show the channel is yours.",
      `Add **${code}** anywhere in your Twitch bio, then press **Check**. You can edit your bio at <https://www.twitch.tv/settings/profile>. Take the code out afterwards.`,
    ],
    rows: [{ type: "row", components: [
      { type: "button", customId: "streams:proof", label: "Check", style: "primary" },
      { type: "button", customId: "streams:proof:no", label: "Cancel", style: "secondary" },
    ] }],
  });
}
