// Stream alerts' settings, as /settings shows them (in this order). Change a default here; read them with
// `await core.settings(guild)`. The four member settings after Members link their own hide while it is off (index.ts).
import type { Core, Settings } from "../core/index.ts";
import { MATURE_START_ON, MEMBERS_START_ON } from "./config.ts";

export const SETTINGS = {
  channel: {
    kind: "channel", label: "Alerts channel", empty: "The server's system channel", channelTypes: ["text", "announcement"],
    help: "Where alerts go. Add channels can pick another for some. In an announcement channel, press Publish on an alert to send it on.",
  },
  pingRole: { kind: "role", label: "Ping role", empty: "Nobody", help: "Pinged by each alert. Members add or drop it with 🔔 Notify me. It must allow anyone to @mention it." },
  liveMessage: { kind: "text", label: "Live message", default: "{ping} **{name}** is live on {platform}!", max: 300, help: "The line above each live alert. {ping} is the ping role. {name} is the channel. You can also use {title} and {game}." },
  videoMessage: { kind: "text", label: "New video message", default: "{ping} **{name}** posted a new video!", max: 300, help: "The line above each new video. The video's link goes under it." },
  ended: { kind: "choice", label: "When a stream ends", default: "edit", choices: { edit: "Show it ended, with the replay", delete: "Delete the alert", keep: "Leave it as it was" } },
  quietFor: { kind: "duration", label: "Ping again only after", default: 2 * 3_600_000, min: 0, max: 24 * 3_600_000, help: "A channel that goes live or posts again sooner gets its alert without the ping." },
  shorts: { kind: "toggle", label: "YouTube Shorts", default: false, help: "Post Shorts too, not only videos." },
  memberAdds: { kind: "toggle", label: "Members link their own", default: MEMBERS_START_ON, help: "Members link their own Twitch channel from the panel. A code in their Twitch bio proves it's theirs." },
  memberRole: { kind: "role", label: "Who may link their own", empty: "Everyone", help: "Only members with this role, like a Streamer role." },
  memberChannel: { kind: "channel", label: "Members' alerts channel", empty: "The alerts channel", channelTypes: ["text", "announcement"], help: "Self-promo usually lives apart from the creator's announcements." },
  memberTopic: { kind: "text", label: "Only members' streams about", default: "", max: 200, help: "In plain words, like \"Minecraft on our server\". Leave it empty to post every stream. The AI checks each title and game." },
  memberMature: { kind: "toggle", label: "Members' 18+ streams", default: MATURE_START_ON, help: "Post members' streams that Twitch marks for mature audiences." },
} as const satisfies Settings;

export type StreamsCore = Core<typeof SETTINGS>;
export type StreamsSettings = Awaited<ReturnType<StreamsCore["settings"]>>;
/** The settings hidden while members can't link their own channels. */
export const MEMBER_KEYS = ["memberRole", "memberChannel", "memberTopic", "memberMature"] as const;
