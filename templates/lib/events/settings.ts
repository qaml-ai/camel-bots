// Events' settings, as /settings > Events shows them (in this order). The server's time zone is core's (General page).
// Change a default here; read them with `(await core.settings(guild)).<key>`.
import type { Core, Settings } from "../core/index.ts";
import { ROLE_PINGS, TEXT } from "./config.ts";

export const SETTINGS = {
  eventChannel: { kind: "channel", label: "Events channel", empty: "Where it's planned", channelTypes: ["text", "announcement"], help: "Where new event cards go." },
  alertChannel: { kind: "channel", label: "Staff alerts", empty: "The event's channel", channelTypes: ["text"], help: "Where the bot tells a host when a card was deleted or a ping didn't go out." },
  eventReminder: { kind: "choice", label: "Event reminder", default: "30m", choices: TEXT.remindChoices, help: "When the people going are pinged before an event starts." },
  pingRole: { kind: "role", label: "Ping a role", empty: "None", help: "New event cards can ping this role. Each event has its own On and Off." },
} as const satisfies Settings;

export type EventsCore = Core<typeof SETTINGS>;
/** The pings each Event reminder choice gives, in ms before the start. A new choice goes here and in TEXT.remindChoices. */
export const REMINDER_TIMES: Record<string, readonly number[]> = { none: [], "15m": [900_000], "30m": [1_800_000], "1h": [3_600_000], "1d": [86_400_000], "1d1h": [86_400_000, 3_600_000] };

export const pingRoleOf = (settings: { pingRole: string | null }): string | null => (ROLE_PINGS ? settings.pingRole : null);
