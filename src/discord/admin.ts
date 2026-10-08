/**
 * What the app layer calls to change bots on Discord: each function updates the directory and then makes the affected
 * guilds' slash commands match (`CommandRegistrar`), returning what registration did. A manifest is validated for
 * Discord before it is saved, so a release Discord can't take is refused rather than half-applied.
 */

import type { BotManifest, Snowflake } from "../types.ts";
import { ManifestError, botCommand, type CommandRegistrar, type SyncResult } from "./commands.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";

export interface DiscordAdmin {
  directory: BotDirectory;
  registrar: CommandRegistrar;
}

/** Create a bot or change its name, description or prefix (a rename renames its command in every guild). */
export async function saveBotProfile(admin: DiscordAdmin, profile: BotProfile): Promise<SyncResult[]> {
  const manifest = await admin.directory.manifest(profile.id);
  if (manifest) botCommand(profile, manifest);
  await admin.directory.upsertBot(profile);
  return admin.registrar.registerBot(profile.id);
}

/** A release or a rollback: point the bot at a version's manifest (null: no release) and re-register its commands. */
export async function releaseBot(admin: DiscordAdmin, bot: string, manifest: BotManifest | null): Promise<SyncResult[]> {
  const profile = await admin.directory.bot(bot);
  if (!profile) throw new ManifestError([`unknown bot ${bot}`]);
  if (manifest) botCommand(profile, manifest);
  await admin.directory.setManifest(bot, manifest);
  return admin.registrar.registerBot(bot);
}

/** Add a bot to a guild (or change its channels there). Throws `BindingConflict` when its name or prefix collides. */
export async function bindBot(admin: DiscordAdmin, bot: string, guild: Snowflake, channels: Snowflake[]): Promise<SyncResult> {
  await admin.directory.bind(bot, guild, channels);
  return admin.registrar.syncGuild(guild);
}

export async function unbindBot(admin: DiscordAdmin, bot: string, guild: Snowflake): Promise<SyncResult> {
  await admin.directory.unbind(bot, guild);
  return admin.registrar.syncGuild(guild);
}

/** Delete a bot: its bindings go, and its command leaves every guild it was in. */
export async function removeBot(admin: DiscordAdmin, bot: string): Promise<SyncResult[]> {
  const guilds = await admin.directory.removeBot(bot);
  const results: SyncResult[] = [];
  for (const guild of guilds) results.push(await admin.registrar.syncGuild(guild));
  return results;
}
