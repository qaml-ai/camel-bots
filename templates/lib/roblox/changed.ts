// Both /settings and the dashboard follow a save with the same group and game updates.
import type { Ctx } from "camel-bots";
import type { RobloxCore } from "./settings.ts";
import { noteKey, readGroup } from "./reads.ts";
import { pickGame, postGame } from "./game.ts";

export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: RobloxCore): Promise<void> {
  const settings = await core.settings(guild);
  if (changed.includes("group")) await readGroup(ctx, core, guild, settings.group);
  if (changed.includes("game") && settings.game) await pickGame(ctx, core, guild, settings.game);
  if (changed.includes("game") || changed.includes("gameChannel")) await postGame(ctx, core, guild);
  if (changed.includes("keyName")) await noteKey(ctx, guild, await core.settings(guild));
}
