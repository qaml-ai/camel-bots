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
    : row.skipped === "role" ? "You don't have the role this server needs for it."
    : row.skipped === "unchecked" ? "I couldn't check whether it's for adults, and this server doesn't post those." : "";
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

// ── The dashboard (page.tsx, dashboard.ts) ──
// Every sentence the page shows that its handlers write: plain words, no Discord markup, periods between ideas. The page
// isn't the bot speaking, so it says "the bot". Names, titles and games are a stranger's words: dashboard.ts cleans and
// cuts them before they go in.


/** Where to pick another channel when one was deleted: the alerts channel, the members' one, or a channel's own. */
export type ChannelPick = "alerts" | "members" | "own" | "any";
const PICK: Record<ChannelPick, string> = {
  alerts: "Pick another Alerts channel in Settings.",
  members: "Pick another Members' alerts channel in Settings.",
  own: "Open it in Channels and pick another channel.",
  any: "Pick another one in Settings, or in the channel's window in Channels.",
};
type Why = "not_added" | "no_permission" | "no_access" | "gone" | "stopped" | "no_channel" | "invalid" | "error" | "busy" | "other";
/**
 * Why a post didn't go and where to fix it, after its first sentence. `test`: a Test alert proves the fix (it posts in
 * that channel), so the words end by saying to press it. `next: false`: the words answer a test, and say nothing of
 * what comes next.
 */
function whyNot(why: string, { test, pick, next = true }: { test: boolean; pick: ChannelPick; next?: boolean }): string {
  const then = test && next ? " Then press Test alert." : "";
  const words: Record<Why, string> = {
    not_added: `The bot isn't added to that channel. In Discord, use /camel add in that channel.${then}`,
    no_permission: `In Discord, open that channel's settings, then Permissions, and let the bot's role Send Messages and Embed Links.${then}`,
    no_access: `The bot can't see that channel. In Discord, open its settings, then Permissions, and let the bot's role View Channel.${then}`,
    gone: `That channel was deleted. ${PICK[pick]}`,
    // core.post's stop: STOP_AFTER refusals, then a try every RETRY_MS (lib/core/post.ts). A good test clears it.
    stopped: `The bot stopped trying there after 3 refusals in a row. It tries again in 6 hours.${then && " Once it's fixed, press Test alert to try now."}`,
    no_channel: "There's no alerts channel. Pick one in Settings.",
    invalid: "Discord refused the message as the bot wrote it. Its owner can see why in its logs.",
    error: "Something went wrong in the bot. Its owner can see why in its logs.",
    busy: "Discord was busy just then. Try again in a minute.",
    other: `Discord refused it.${!next ? "" : test ? " Press Test alert to try again." : " The bot tries again at the next alert."}`,
  };
  return words[why as Why] ?? words.other;
}
/** What happened, for History: past, with no fix (the notice box has the fix while it still needs one). */
const CAUSE: Record<Why, string> = {
  not_added: "The bot wasn't added to that channel.", no_permission: "The bot wasn't allowed to post there.",
  no_access: "The bot couldn't see that channel.", gone: "That channel was deleted.", stopped: "The bot had stopped trying there after 3 refusals.",
  no_channel: "There was no alerts channel.", invalid: "Something went wrong in the bot.", error: "Something went wrong in the bot.",
  busy: "Discord was busy.", other: "Discord refused it.",
};
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "Nova", "Nova and Ari", "Nova, Ari and 3 more". */
const names = (list: readonly string[], more: number) => {
  if (!more && list.length <= 2) return list.join(" and ");
  return `${list.join(", ")} and ${more} more`;
};

export const PAGE = {
  /** A tile's small line under its count. */
  of: (max: number) => `of ${max}`,
  platform: { twitch: "Twitch", youtube: "YouTube" } as Readonly<Record<string, string>>,
  handle: (platform: string, key: string) => (platform === "twitch" ? `twitch.tv/${key}` : "YouTube channel"),
  memberDetail: "A member's channel",
  /** A channel's Status, and a member's. */
  status: { live: "Live", on: "Posting", trouble: "Needs a look", posting: "Posting", blocked: "Blocked" },
  /** A held-back member's Status: why, in plain words. */
  heldTag: { unsafe: "Held back: rules", topic: "Held back: not about the topic", mature: "Held back: 18+", role: "Held back: no role",
    unchecked: "Held back: 18+ unknown" } as Readonly<Record<string, string>>,
  /** A length in words: "45 minutes", "1 hour", "3 hours 12 minutes" (lengthText's "3 h 12 min" is the alert's). */
  length: (ms: number) => {
    const minutes = Math.max(1, Math.round(ms / 60_000)), hours = Math.floor(minutes / 60);
    return [hours ? count(hours, "hour") : "", minutes % 60 ? count(minutes % 60, "minute") : ""].filter(Boolean).join(" ");
  },
  liveFor: (length: string) => `Live for ${length}`,

  /** One line per thing that needs a look: the notice box and the channel's window. */
  gone: (name: string) => `Twitch can't find ${name} any more. They may have changed their name. Add the new name, then remove this one.`,
  feedQuiet: (name: string, days: number) => `YouTube hasn't answered about ${name} for ${days <= 1 ? "a day" : `${days} days`}. The bot keeps trying.`,
  /** The channels whose last alert didn't post in one channel for one reason: one line for them all. */
  failed: (list: readonly string[], more: number, why: string, fix: { test: boolean; pick: ChannelPick }) =>
    `${list.length + more === 1 ? "The last alert for" : "The last alerts for"} ${names(list, more)} didn't post. ${whyNot(why, fix)}`,
  /** A kind of post that isn't going out, as core keeps it (no one channel to name), by its kind: never stored text. */
  postProblem: (purpose: string, why: string, fix: { test: boolean; pick: ChannelPick }) => `${({
    live: "Live alerts aren't posting.", "member-live": "Members' live alerts aren't posting.", video: "New videos aren't posting.",
    test: "The last test alert didn't post.", "member-test": "The last test in the members' channel didn't post.",
    panel: "The members' panel didn't post.",
  } as Readonly<Record<string, string>>)[purpose] ?? "Some alerts aren't posting."} ${whyNot(why, fix)}`,
  pingRole: "The ping role needs a look. Pick it again in Settings to see why.",
  shortsOver: "Shorts aren't posted here. The bot's owner has set how many channels other servers can follow, and Shorts would pass it.",
  notifyRole: "Notify me can't give out the ping role. Press Make a ping role for one members can join.",
  otherProblem: "Stream alerts had a problem. The bot keeps trying.",
  /** The notice box past its first lines. */
  more: (n: number) => `And ${n} more in Channels.`,

  /** Why a member's stream was held back (members.ts), and what staff can change. */
  held: {
    unsafe: "Its title or channel name looked against the rules here.",
    topic: "It didn't seem to fit the server's topic. If it does, change Only members' streams about in Settings.",
    mature: "Twitch marks it for mature audiences, and this server doesn't post those. Turn on Members' 18+ streams in Settings to post these.",
    role: "They don't have the role this server needs for it. Give them the role, or change Who may link their own with the bot's settings command in Discord.",
    unchecked: "The bot couldn't check whether it's for adults, and this server doesn't post those. It checks again at their next stream.",
  } as Readonly<Record<string, string>>,
  heldLine: (why: string) => `Their last stream wasn't posted. ${PAGE.held[why] ?? ""}`.trim(),
  /** A member's channel staff removed: blocked from when they did, until the daily sweep deletes it (BLOCK_MS). */
  blockedLine: (days: number) => `Staff removed it. They can link it again in ${count(days, "day")}. To post its alerts sooner, add it with Add channels. It becomes one of the server's channels.`,

  /** The channel window's Message hint, by platform: one line (the preview shows the rest). */
  messageHint: {
    twitch: "The line above its alerts. {ping} is the ping role, {name} the channel, {platform} Twitch, {title} the stream's title. Empty it for the server's message.",
    youtube: "The line above its new videos. {ping} is the ping role, {name} the channel, {title} the video's title. Empty it for the server's message.",
  } as Readonly<Record<string, string>>,
  lastVideo: (title: string) => `Last video: ${title}`,

  /** History: a tag (a word or two, so a phone still shows the row's time) and a line for each kind of entry. */
  tag: {
    live: "Went live", ended: "Ended", video: "Video", short: "Short", held: "Held", failed: "Didn't post",
    gone: "Not found", back: "Found", renamed: "Renamed",
  } as Readonly<Record<string, string>>,
  wentLive: (game: string) => (game ? `Went live in ${game}.` : "Went live."),
  ended: (length: string) => `The stream ended after ${length}.`,
  video: (short: boolean) => (short ? "Posted a new Short." : "Posted a new video."),
  heldEntry: (why: string, game: string) => `${game ? `A stream in ${game}` : "The stream"} was held back. ${PAGE.held[why] ?? ""}${
    PAGE.titleHidden(why) ? ` ${PAGE.titleHidden(why)}` : ""}`.trim(),
  /** A held stream's title shows only when the AI checked it (a topic hold): a role or 18+ hold comes before the check. */
  titleHidden: (why: string) => (["role", "mature", "unchecked"].includes(why) ? "Title not shown. The bot didn't check it." : ""),
  failedEntry: (why: string) => `The alert didn't post. ${CAUSE[why as Why] ?? CAUSE.other}`,
  goneEntry: "Twitch couldn't find this channel. They may have changed their name.",
  backEntry: "Twitch found this channel again.",
  renamed: (from: string) => `Changed their Twitch name from ${from}.`,

  /** Settings: who gets pinged, the line beside Make a ping role, and where the members' panel is posted from. */
  /** Under Who gets pinged's No role (its choices are the page's: fixed words, the same in every bot). */
  noPing: (everyone: boolean, makeRole: boolean) => `${everyone ? "Alerts ping @everyone." : "Alerts ping nobody."}${makeRole
    ? " Choose A role, or press Make a ping role for one members join with Notify me." : " Choose A role to ping one."}`,
  pickedRole: "Members can't add this ping role themselves. Press Make a ping role to give them one they can.",
  ownPing: (n: number) => (n === 1 ? "1 channel has its own ping role, so this doesn't change it." : `${n} channels have their own ping role, so this doesn't change them.`),
  panel: (command: string) => `To post the members' panel, use /${command} in Discord, in the channel where it should go, and press Post the panel.`,

  /** Done words. */
  saved: "Saved.",
  savedChannel: (name: string) => `Saved. The next alert for ${name} uses it.`,
  /** Test alert's done words: short, since the page cuts them at 200 characters (the notice box has the details). */
  tested: (members: boolean) => `Posted a test in the alerts channel${members ? " and the members' one" : ""}.`,
  fixed: (n: number) => `That clears ${n === 1 ? "a problem" : `${n} problems`} in Needs a look.`,
  /** A test that didn't post in the alerts channel: whether the members' one did, and why (short: 200 at most). */
  testFailed: (why: string, members: boolean) => `${members ? "The test posted in the members' channel, not the alerts channel."
    : "The test didn't post in the alerts channel."} ${whyNot(why, { test: false, pick: "alerts", next: false })}`,
  membersTestFailed: (why: string) => `The members' test didn't post. ${whyNot(why, { test: false, pick: "members", next: false })}`,
  testedRole: {
    ok: "The ping role can be pinged.", none: "There's no ping role, so nobody is pinged.",
    deleted: "The ping role was deleted. Pick another one in Settings.", unpingable: "The ping role can't be pinged yet. See Needs a look.",
  },
  roleMade: "Made @Stream pings and set it as the ping role. Members get it with Notify me on each alert.",

  /** Refusals: what to do next, in plain words. */
  reload: "That didn't work. Reload the page and try again.",
  notListed: "That channel isn't on the list any more.",
  memberRow: "A member's channel can't be changed here. Remove it, or pick the Members' alerts channel in Settings.",
  pickRole: "Pick a role in this server. It can't be @everyone, or a role a bot or app manages.",
  pickChannel: "Pick a text or announcement channel in this server that the bot can see.",
  pickPingRole: "Pick a ping role, or choose No role.",
  shortsWait: "You just changed YouTube Shorts. Try again in half a minute.",
  memberRoleInDiscord: "Change this in Discord.",
  noLinks: "Paste a Twitch or YouTube channel, one a line.",
  messageLong: "Keep the message to 300 characters.",
  testWait: "You just sent a test. Try again in a few seconds.",
  roleThere: (name: string) => `The bot made @${name} already. Pick it as the Ping role in Settings.`,
  /** Make a ping role when the roles can't be read or the role can't be made, by cause (setup.ts roleCause). */
  roleFailed: {
    busy: "Discord didn't answer just now. Try again in a minute.",
    consent: "This server hasn't allowed the bot to manage roles. Someone who manages it can allow that where the bot was added.",
    limit: "The bot has made as many roles here as it may. Delete one it made, then try again.",
    permission: "The bot needs Manage Roles in this server to make the role.",
    other: "The bot couldn't make the role. Try again in a minute.",
  } as Readonly<Record<string, string>>,
  noMakeRole: "Pick a Ping role in Settings.",
  settingBad: (label: string) => `${label} doesn't fit. Check it and try again.`,
  /** Under Add channels: that the list is full, or how many more fit when that's fewer than one form takes. */
  full: "The list is full. Remove a channel to add another.",
  room: (n: number) => `There's room for ${n} more.`,
  /** The line over the Members table: how members link theirs, or that they can't. */
  membersOn: "Members link their own Twitch channel from the panel in Discord.",
  membersOff: "Members can't link their own Twitch channels here. Turn it on in Settings.",
};
