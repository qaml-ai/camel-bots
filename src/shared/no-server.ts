/**
 * What someone who manages no Discord server is told where they would add a bot to one: the add-to-server picker, when
 * their list of servers is empty (web/src/pages/bot/add/pickers.tsx), and camel-builder, told once from what their
 * servers said when they signed up (users.manages_a_server: src/api/signup-context.ts; Builder.noServer).
 *
 * No imports: the web app imports this file too, as `@shared/no-server`.
 */

/**
 * Whether people can talk to `bot` in their DMs with camelBot, with no server of their own: a bot of Camel's app that
 * chats in DMs now (the API's `chatsInDms`: its manifest's `dmChat`, else carried over, with a message handler, and not
 * paused; BotDirectory.dmChats). They start there with camel-builder's Try it here after it publishes the bot, or the
 * bot's Talk to button, a reply, or its Chat in DMs button on its message (docs/discord-ui.md, "DMs with camelBot"). An
 * own app's bot DMs only people it shares a server with.
 */
export function chatsInDms(bot: { app: object | null; chatsInDms: boolean }): boolean {
  return bot.app === null && bot.chatsInDms;
}

/**
 * The help, with the bot's name. `dms` (chatsInDms): first that it needs no server, as it chats in their DMs with
 * camelBot, and the buttons that start it there; else that they can try it in its test channel until they have one.
 */
export function noServerHelp(name: string, dms: boolean): string {
  const add = `Only a server's owner or admins can add bots. Ask whoever runs your server to add ${name}, or make your own server in Discord. It's free.`;
  if (!dms) return `${add} Until then, you can try it in its test channel here.`;
  return `You don't need a server to use ${name}. ${name} chats in your Discord DMs with camelBot. ` +
    `There, press Try it here after camel-builder publishes ${name}, or Talk to ${name} under one of ${name}'s messages. ${add}`;
}
