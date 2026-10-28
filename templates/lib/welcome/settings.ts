// Welcome's settings, as /settings shows them (in this order): what each server's staff change. The messages start as
// config.ts's texts; change a default there, add a setting here and read it with `(await core.settings(guild)).<key>`.
import type { Core, Settings } from "../core/index.ts";
import { DM_TEXT, GOODBYE_TEXT, WELCOME_DM, WELCOME_TEXT } from "./config.ts";

const PLACEHOLDERS = "{user} mentions them, {name} is their name, {server} the server's, {count} its member count.";

const ALL = {
  channel: { kind: "channel", label: "Welcome channel", empty: "The server's system channel", channelTypes: ["text", "announcement"], help: "Where welcome cards and goodbyes go. The bot must be added there." },
  message: { kind: "text", label: "Welcome message", default: WELCOME_TEXT, max: 1000, help: PLACEHOLDERS },
  guide: { kind: "channels", label: "Channels to point to", max: 5, help: "Listed on the welcome card: where to start (rules, roles, chat)." },
  autoRoles: { kind: "roles", label: "Roles given on joining", max: 5, help: "Everyone who joins gets these (bots don't). The bot's role must be above them." },
  dm: { kind: "toggle", label: "Welcome DM", default: false, help: "Also DM each new member (some have DMs from servers off)." },
  dmMessage: { kind: "text", label: "Welcome DM message", default: DM_TEXT, max: 1000, help: PLACEHOLDERS },
  goodbye: { kind: "toggle", label: "Goodbye messages", default: false, help: "Say so in the welcome channel when someone leaves." },
  goodbyeMessage: { kind: "text", label: "Goodbye message", default: GOODBYE_TEXT, max: 300, help: "{name}, {server} and {count}, as above." },
} as const satisfies Settings;

/** The DM's settings: in /settings only with WELCOME_DM on (config.ts). */
const DM_SETTINGS: readonly string[] = ["dm", "dmMessage"];
/** What /settings shows. The DM's keep their type either way: join.ts reads them only with WELCOME_DM on. */
export const SETTINGS = (WELCOME_DM ? ALL : Object.fromEntries(Object.entries(ALL).filter(([key]) => !DM_SETTINGS.includes(key)))) as typeof ALL;

export type WelcomeCore = Core<typeof SETTINGS>;
export type WelcomeSettings = Awaited<ReturnType<WelcomeCore["settings"]>>;
