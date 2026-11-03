import type { Bot, CopyChoice, PreviewServer } from "@/api";

/**
 * The words around a test channel that copies a real server (docs/test-server-copy.md, "The web"): the ⋯ menu's item,
 * the lock's tooltip, the channel's welcome, a copy that failed, and the server picker's rows. `server` undefined:
 * not known yet (or copies are off), so it reads as before.
 */

/** "Cozy Corner's", and "Dice Goblins'" for a name that ends in s. */
const whose = (name: string) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

/** The ⋯ menu's first item. */
export const copyMenuLabel = (server: PreviewServer | undefined) => (server?.copying ? `Copied server: ${server.copying.name}` : "Copy your server");

/** The lock's tooltip by the channel's name. */
export const lockText = (server: PreviewServer | undefined) =>
  server?.copying ? `Only you see this. It copies ${whose(server.copying.name)} channels and roles. Nothing goes to Discord.` : "Only you see this. Nothing goes to Discord.";

/** In the channel's welcome, while it copies a server. */
export const welcomeCopyLine = (server: PreviewServer | undefined) => (server?.copying ? `This channel copies ${whose(server.copying.name)} channels and roles.` : null);

/**
 * A copy that couldn't be made: the made-up server stands in, and the server's words say why. The answer doesn't name
 * the server it tried, so "your server".
 */
export function failedCopyLine(server: PreviewServer | undefined): string | null {
  if (!server?.problem || server.copying) return null;
  const why = server.problem.trim();
  return `Couldn't copy your server just now, so this test used the made-up server.${why ? ` ${/[.!?]$/.test(why) ? why : `${why}.`}` : ""}`;
}

/** The app that has to be in a server to copy it: camelBot, or the bot's own. */
export const appName = (bot: Pick<Bot, "app">) => bot.app?.name ?? "camelBot";

/**
 * The picker's servers, in the server's order, the one copied marked. One copied that isn't among those the person
 * manages (a bot put in a server with `/camel add`) comes first, so what's copied always shows.
 */
export function pickerRows(server: PreviewServer): Array<CopyChoice & { copying: boolean }> {
  const copied = server.copying;
  const rows = server.choices.map((choice) => ({ ...choice, copying: choice.guild === copied?.guild }));
  if (copied && !rows.some((row) => row.copying)) rows.unshift({ guild: copied.guild, name: copied.name, iconUrl: copied.iconUrl, ready: true, copying: true });
  return rows;
}
