import { translate } from "@/i18n";
import type { Bot, CopyChoice, PreviewServer } from "@/api";

/**
 * The words around a test channel that copies a real server (docs/test-server-copy.md, "The web"): the ⋯ menu's item,
 * the lock's tooltip, the channel's welcome, a copy that failed, and the server picker's rows. `server` undefined:
 * not known yet (or copies are off), so it reads as before. The server's name goes in as a named value, so each
 * language places it in its own sentence.
 */

/** The ⋯ menu's first item. */
export const copyMenuLabel = (server: PreviewServer | undefined) =>
  server?.copying ? translate("Test copy of {server}", { server: server.copying.name }) : translate("Copy your server");

/** Under it: what the copy means. */
export const copyMenuNote = (server: PreviewServer | undefined) =>
  server?.copying ? translate("Your real server isn't changed.") : translate("Test with its real channels and roles.");

/** The lock's tooltip by the channel's name. */
export const lockText = (server: PreviewServer | undefined) =>
  server?.copying
    ? translate("Only you see this. Its channels and roles come from {server}. Nothing goes to Discord.", { server: server.copying.name })
    : translate("Only you see this. Nothing goes to Discord.");

/** In the channel's welcome, while it copies a server. */
export const welcomeCopyLine = (server: PreviewServer | undefined) =>
  server?.copying ? translate("Its channels and roles come from {server}.", { server: server.copying.name }) : null;

/** A copy that couldn't be made, so the made-up server stands in: which server, and why. */
export function failedCopyLine(server: PreviewServer | undefined): string | null {
  if (!server?.problem || server.copying) return null;
  const tried = server.tried;
  if (tried) {
    if (tried.notManager) return translate("You don't manage {server} anymore, so this test used the made-up server.", { server: tried.name });
    return tried.gone
      ? translate("{app} isn't in {server} anymore, so this test used the made-up server.", { app: tried.app, server: tried.name })
      : translate("Couldn't copy {server} just now, so this test used the made-up server.", { server: tried.name });
  }
  // Without the server tried, the server's own words (in English) are the reason.
  const problem = server.problem.trim().replace(/[.!?]$/, "");
  return problem
    ? translate("{problem}, so this test used the made-up server.", { problem })
    : translate("Couldn't copy your server just now, so this test used the made-up server.");
}

/** The app that has to be in a server to copy it: camelBot, or the bot's own. */
export const appName = (bot: Pick<Bot, "app">) => bot.app?.name ?? "camelBot";

/** A failed copy still lets the person pick the made-up server. */
export const madeUpInUse = (server: PreviewServer) => !server.copying && !server.problem;

/** The person's pick, ignoring failed copies and servers worked out for them. */
export function pickKey(server: PreviewServer | undefined): string | undefined {
  if (!server || server.problem) return undefined;
  if (server.copying?.chosen) return `copy:${server.copying.guild}`;
  return server.madeUpChosen ? "made-up" : "none";
}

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
