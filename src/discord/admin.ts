/**
 * What the app layer calls to change bots on Discord: each function updates the directory and then makes the affected
 * slash commands match, returning what registration did: the guilds' commands of the shared app (`CommandRegistrar`),
 * or a bring-your-own app's global commands (`syncAppCommands`). A manifest is validated for Discord before it is
 * saved, so a release Discord can't take is refused rather than half-applied.
 */

import type { BotManifest, Snowflake } from "../types.ts";
import { AppUnavailable, type DiscordApps } from "./apps.ts";
import { ManifestError, botCommand, syncAppCommands, type CommandRegistrar, type SyncResult } from "./commands.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";

export interface DiscordAdmin {
  directory: BotDirectory;
  registrar: CommandRegistrar;
  /** Bring-your-own apps; absent when they are off (no token vault). */
  apps?: DiscordApps;
}

/** A bring-your-own app's commands for its bot's released manifest. An app that is not ready gets them when it is again. */
async function syncApp(admin: DiscordAdmin, profile: BotProfile, manifest: BotManifest | null): Promise<void> {
  if (!profile.app) return;
  if (!admin.apps) throw new Error("bring-your-own Discord apps are not configured on this server");
  let client;
  try {
    client = await admin.apps.client(profile.app);
  } catch (error) {
    if (error instanceof AppUnavailable) return;
    throw error;
  }
  await syncAppCommands(client.rest, profile.app, profile, manifest);
}

/**
 * Create a bot or change its name, description or prefix (a rename renames its command in every guild). Under its own
 * app (`profile.app`) there is nothing to register: its commands are the app's own, which carry neither.
 */
export async function saveBotProfile(admin: DiscordAdmin, profile: BotProfile): Promise<SyncResult[]> {
  const manifest = await admin.directory.manifest(profile.id);
  if (manifest) botCommand(profile, manifest);
  await admin.directory.upsertBot(profile);
  return profile.app ? [] : admin.registrar.registerBot(profile.id);
}

/** A release or a rollback: point the bot at a version's manifest (null: no release) and re-register its commands. */
export async function releaseBot(admin: DiscordAdmin, bot: string, manifest: BotManifest | null): Promise<SyncResult[]> {
  const profile = await admin.directory.bot(bot);
  if (!profile) throw new ManifestError([`unknown bot ${bot}`]);
  if (manifest) botCommand(profile, manifest);
  await admin.directory.setManifest(bot, manifest);
  // Under its own app, its commands are the app's alone: the shared app's guilds have nothing of it to change.
  if (profile.app) {
    await syncApp(admin, profile, manifest);
    return [];
  }
  return admin.registrar.registerBot(bot);
}

/**
 * Move a bot to a bring-your-own app (ready, and serving no other bot), or back to the shared app (null). Its commands
 * leave where it was (the app's global commands, or its guild commands under the shared app) and appear where it goes.
 * Throws `BindingConflict` (moving back, when its name or prefix now collides in one of its guilds) or `AppUnavailable`.
 * The move itself stands once made, even when a sync after it fails: moving it where it already is syncs its commands
 * there again (a resync sends only what differs), which repairs that.
 */
export async function moveBot(admin: DiscordAdmin, bot: string, app: Snowflake | null): Promise<SyncResult[]> {
  const before = await admin.directory.bot(bot);
  if (!before) throw new ManifestError([`unknown bot ${bot}`]);
  const manifest = await admin.directory.manifest(bot);
  if ((before.app ?? null) === app) {
    const results = await admin.registrar.registerBot(bot);
    await syncApp(admin, before, manifest);
    return results;
  }
  if (app) {
    if (!admin.apps) throw new Error("bring-your-own Discord apps are not configured on this server");
    // Refused before anything changes when the app can't be used.
    await admin.apps.client(app);
  }
  await admin.directory.setApp(bot, app);
  // The shared app's guilds first: they drop or gain it whatever its own apps' syncs do.
  const results = await admin.registrar.registerBot(bot);
  if (before.app) await syncApp(admin, before, null);
  if (app) await syncApp(admin, { ...before, app }, manifest);
  return results;
}

/**
 * Add a bot to a guild (or change its channels there), and sync that guild's shared-app commands (null for a bot under
 * its own app). Throws `BindingConflict` when its name or prefix collides.
 */
export async function bindBot(admin: DiscordAdmin, bot: string, guild: Snowflake, channels: Snowflake[]): Promise<SyncResult | null> {
  await admin.directory.bind(bot, guild, channels);
  return (await admin.directory.bot(bot))?.app ? null : admin.registrar.syncGuild(guild);
}

/** Returns null for a bot under its own app (its global commands don't depend on its guilds). */
export async function unbindBot(admin: DiscordAdmin, bot: string, guild: Snowflake): Promise<SyncResult | null> {
  await admin.directory.unbind(bot, guild);
  return (await admin.directory.bot(bot))?.app ? null : admin.registrar.syncGuild(guild);
}

/** Delete a bot: its bindings go, and its commands leave every guild it was in (or its own app). */
export async function removeBot(admin: DiscordAdmin, bot: string): Promise<SyncResult[]> {
  const profile = await admin.directory.bot(bot);
  if (profile?.app) await syncApp(admin, profile, null);
  const guilds = await admin.directory.removeBot(bot);
  if (profile?.app) return [];
  const results: SyncResult[] = [];
  for (const guild of guilds) results.push(await admin.registrar.syncGuild(guild));
  return results;
}
