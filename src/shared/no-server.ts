/**
 * What someone who manages no Discord server is told where they would add a bot to one: the add-to-server picker, when
 * their list of servers is empty (web/src/pages/bot/add/pickers.tsx), and camel-builder, told once from what their
 * servers said when they signed up (users.manages_a_server: src/api/signup-context.ts; Builder.noServer).
 *
 * No imports: the web app imports this file too, as `@shared/no-server`.
 */

/**
 * Whether people can talk to `bot` in their DMs with camelBot, with no server of their own: none can yet. A DM reaches a
 * bot of Camel's app only as a reply to its message, or once the person used its command or button in a server
 * (src/discord/messages.ts dmTarget), and someone with no server can do neither; an own app's bot DMs only people it
 * shares a server with. The DM redesign (docs/discord-ui.md, "DMs with camelBot", PR 2) adds an opt-in, `dmChat`, and
 * buttons to switch who you're talking to: then this is a bot of Camel's app with `dmChat` on.
 */
export function chatsInDms(_bot: { app: object | null }): boolean {
  return false;
}

/** The help, with the bot's name: `dms` (chatsInDms) adds talking to it in their DMs with camelBot. */
export function noServerHelp(name: string, dms: boolean): string {
  return `Only a server's owner or admins can add bots. Ask whoever runs your server to add ${name}, or make your own server in Discord. It's free. ` +
    `Until then, you can ${dms ? `talk to ${name} in your DMs with camelBot, or ` : ""}try it in its test channel here.`;
}
