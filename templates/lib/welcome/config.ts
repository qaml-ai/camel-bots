// Welcome's code defaults: the words of the welcome card, DM and goodbye (staff can change the messages in /settings;
// these are what they start as), and the role pickers staff post with `welcome role-panel`. What a bot owner asks for
// when the bot is made lands here ("say Welcome to the Cafe!", "a color picker with Red, Green and Blue").
//
// Placeholders: {user} mentions them, {name} is their name, {server} the server's name, {count} its member count.

/** The welcome card's heading. */
export const WELCOME_TITLE = "Welcome, {name}!";
/** The card's text: the Welcome message setting starts as this. */
export const WELCOME_TEXT = "Welcome to **{server}**, {user}! We're glad you're here.";
/** The small line at the card's foot. */
export const WELCOME_FOOTER = "You're member #{count}";
/** Before the channels the "Channels to point to" setting lists. */
export const GUIDE_TEXT = "**Start here:**";
/**
 * The welcome DM, off in code: the bot then DMs nobody, and its servers aren't asked for Manage Messages (DMs need
 * `messages: true` in the manifest). On (true): the manifest asks for it, /settings shows Welcome DM and its message,
 * and each server that turns Welcome DM on there DMs its new members.
 */
export const WELCOME_DM: boolean = false;
/** The welcome DM (with WELCOME_DM, when the Welcome DM setting is on). */
export const DM_TEXT = "Welcome to {server}, {name}! Say hi in the server when you're ready.";
/** Said when someone leaves (when Goodbye messages are on). No {user}: a mention of someone who left shows as an id. */
export const GOODBYE_TEXT = "👋 **{name}** left the server. We're {count} now.";

/** A role picker: buttons (20 roles at most) or a select (25), each role by its name in the server. */
export interface RolePanel {
  /** 1-16 lowercase letters, digits and -: what staff pick in `welcome role-panel`. */
  id: string;
  title: string;
  text: string;
  /** "multiple": any of them (a click adds or takes one); "single": one at a time (picking one takes the others). */
  choice: "multiple" | "single";
  style: "buttons" | "select";
  /**
   * The roles, by name: the server's role of that name (any case), or one the bot makes with `color` when it has none.
   * A role the bot makes is below its own, so it can give it; one staff made must be below the bot's role.
   */
  roles: ReadonlyArray<{ name: string; emoji?: string; description?: string; color?: number }>;
}

/** The role pickers, the first one posted when staff don't pick. */
export const ROLE_PANELS: readonly RolePanel[] = [
  {
    id: "pings", title: "🔔 Pick your pings", text: "Choose what you want to hear about. Click again to stop.", choice: "multiple", style: "buttons",
    roles: [
      { name: "Announcements", emoji: "📢" },
      { name: "Events", emoji: "🎉" },
      { name: "Giveaways", emoji: "🎁" },
    ],
  },
  {
    id: "colors", title: "🎨 Pick a color", text: "Your name's color, one at a time.", choice: "single", style: "select",
    roles: [
      { name: "Red", emoji: "🔴", color: 0xed4245 },
      { name: "Green", emoji: "🟢", color: 0x57f287 },
      { name: "Blue", emoji: "🔵", color: 0x3498db },
    ],
  },
];
