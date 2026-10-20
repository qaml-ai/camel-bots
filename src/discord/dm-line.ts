/**
 * The name line (docs/discord-ui.md, "DMs with camelBot"). In a DM with the shared app, Discord shows every message as
 * camelBot's, camel-builder's and every bot's alike, so each message a bot posts there starts with its name in Discord's
 * small grey text: `-# mochi`; a bot that doesn't chat in DMs (dm-chat.ts) says so: `-# remindy · can't read replies`.
 * camel-builder's messages have none: no line means camel-builder. Own apps' bots (their DMs show their own name),
 * server channels and webhook personas get none.
 *
 * The line takes room from the message (validate.ts, `Context.line`): content that fits Discord's 2,000 characters but
 * not with the line is shortened to fit, ending with "…", with a warning in the bot's logs; a layout over its limits less
 * the line is refused, saying why.
 */
import { ComponentType } from "./api.ts";
import { isLayout, type DiscordMessagePayload } from "./validate.ts";

/** Text as markdown shows it, written as it is (a name like `my_bot_x` would turn italic). */
export const escapeMarkdown = (text: string) => text.replace(/[\\*_~`|<>[\]()#:@]/g, "\\$&");

/** What the line of a bot that doesn't chat in DMs adds: a reply to it isn't sent (dm-chat.ts). */
export const CANT_READ = " · can't read replies";

/** The line a bot's DM messages start with: its handle (`bot.name`), small and grey; `reads` false: it can't read replies. */
export function nameLine(bot: { name: string }, reads = true): string {
  return `-# ${escapeMarkdown(bot.name)}${reads ? "" : CANT_READ}`;
}

type Payload = Omit<DiscordMessagePayload, "files">;

/**
 * A new message with the line first: before its content, as its content when it has none (embeds, files or buttons
 * only), or as a layout's first text component (a layout has no content).
 */
export function withNameLine<P extends Payload>(payload: P, line: string): P {
  if (isLayout(payload)) return { ...payload, components: [{ type: ComponentType.TEXT_DISPLAY, content: line }, ...(payload.components ?? [])] };
  return { ...payload, content: payload.content ? `${line}\n${payload.content}` : line };
}

/**
 * An edit's body with the line, only where the edit sets content or a layout: Discord keeps what an edit leaves out,
 * the content with its line among it, so an edit of embeds alone stays as it is.
 */
export function withNameLineEdit<P extends Payload>(body: P, line: string): P {
  return isLayout(body) || typeof body.content === "string" ? withNameLine(body, line) : body;
}
