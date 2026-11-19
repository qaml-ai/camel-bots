// Announce's settings, as /settings > Announcements shows them (in this order). The server's time zone is core's
// (General page). Change a default here; read them with `(await core.settings(guild)).<key>`.
import type { Ctx } from "camel-bots";
import { endRepeatingReminders } from "./reminders.ts";
import { COLORS, type Core, type Settings } from "../core/index.ts";
import { ROLE_PINGS } from "./config.ts";

export const SETTINGS = {
  postChannel: { kind: "channel", label: "Posts channel", empty: "Where it's written", channelTypes: ["text", "announcement"], help: "Where new posts go unless the form says another." },
  alertChannel: { kind: "channel", label: "Staff alerts", empty: "Where the post was made", channelTypes: ["text"], help: "Where the bot says when a post couldn't go out." },
  reminderChannel: { kind: "channel", label: "Reminders channel", empty: "Where they set it", channelTypes: ["text"], help: "Used when the bot can't post where a reminder was set." },
  reminders: { kind: "toggle", label: "Members' reminders", default: true, help: "Off stops new reminders and repeating ones. Reminders set to go off once still do." },
  pingList: { kind: "toggle", label: "🔔 Ping list", default: true, help: "A Ping me button on posts, so members can choose to be pinged." },
  pingRole: { kind: "role", label: "Ping a role", empty: "None", help: "Posts can ping this role. Each post has its own On and Off." },
  postStyle: { kind: "choice", label: "Post look", default: "card", choices: { card: "A card with a coloured bar", plain: "A plain message" } },
  postColor: { kind: "number", label: "Card colour", integer: true, min: 0, max: 16777215, default: COLORS.brand, help: "The colour of the bar on announcement cards." },
} as const satisfies Settings;

export type AnnounceCore = Core<typeof SETTINGS>;

/** The Ping a role setting's role, or none while ROLE_PINGS is off (config.ts): the one place a post decides to ping a role. */
export const pingRoleOf = (settings: { pingRole: string | null }): string | null => (ROLE_PINGS ? settings.pingRole : null);

/** Shared by /settings and the dashboard, after their checked writes. */
export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: AnnounceCore): Promise<void> {
  if (changed.includes("reminders") && !(await core.settings(guild)).reminders) {
    await endRepeatingReminders(ctx, guild);
  }
}
