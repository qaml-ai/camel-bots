// What a settings change sets off, the same for /settings and the dashboard's Settings: the group read again, the game
// picked (or forgotten when emptied) and its post, and the ranking key looked for under a new Key name.
import type { Ctx } from "camel-bots";
import type { RobloxCore } from "./settings.ts";
import { noteKey, readGroup } from "./reads.ts";
import { clearGame, pickGame, postGame } from "./game.ts";

export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: RobloxCore): Promise<void> {
  const settings = await core.settings(guild);
  if (changed.includes("group")) await readGroup(ctx, core, guild, settings.group);
  if (changed.includes("game")) await (settings.game ? pickGame(ctx, core, guild, settings.game) : clearGame(ctx, core, guild));
  if (changed.includes("game") || changed.includes("gameChannel")) await postGame(ctx, core, guild);
  if (changed.includes("keyName")) await noteKey(ctx, guild, settings);
}
