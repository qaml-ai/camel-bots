/**
 * Who a bot's messages come from in Discord. With the shared app it is always the camel app (Discord's APP badge,
 * the app's avatar), whatever the bot is called; the bot's own name and emoji live only in our chrome. When a bot
 * brings its own Discord app, this becomes that app's name and avatar.
 */
export interface PreviewAuthor {
  name: string;
  avatar: { emoji: string } | { url: string };
}

export const CAMEL_APP: PreviewAuthor = { name: "camel", avatar: { emoji: "🐫" } };
