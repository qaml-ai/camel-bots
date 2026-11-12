/**
 * What the app layer calls to change bots on Discord: each function updates the directory and then makes the affected
 * slash commands match, returning what registration did: the guilds' commands of the shared app (`CommandRegistrar`),
 * or a bring-your-own app's global commands (`syncAppCommands`). A manifest is validated for Discord before it is
 * saved, so a release Discord can't take is refused rather than half-applied.
 */

import { syncOwnGuildCommands } from "./server-command-sync.ts";
import type { BotManifest, Snowflake } from "../types.ts";
import { AppUnavailable, type DiscordApps } from "./apps.ts";
import { ManifestError, botCommand, registrationDetail, syncAppCommands, type CommandRegistrar, type SyncResult } from "./commands.ts";
import { DiscordApiError, DiscordTimeoutError } from "./rest.ts";
import { botPermissions } from "./install.ts";
import type { ALL_CHANNELS, BindOptions, BotDirectory, BotProfile } from "./directory.ts";

export interface DiscordAdmin {
  directory: BotDirectory;
  registrar: CommandRegistrar;
  /** Bring-your-own apps; absent when they are off (no token vault). */
  apps?: DiscordApps;
}

/**
 * A bring-your-own app's commands for its bot's released manifest. An app that is not ready gets them when it is again.
 * A refusal is recorded for the bot's page (`setRegistrationProblem`), since the release itself stands, and thrown.
 * With `install` (the bot runs under the app, not one leaving it), its own install link is made to add the bot with the
 * manifest's permissions too (`syncInstallLink`, which never throws).
 */
async function syncApp(admin: DiscordAdmin, profile: BotProfile, manifest: BotManifest | null, { install = true, servers = true }: { install?: boolean; servers?: boolean } = {}): Promise<void> {
  if (!profile.app) return;
  if (!admin.apps) throw new Error("bring-your-own Discord apps are not configured on this server");
  let client;
  try {
    client = await admin.apps.client(profile.app);
  } catch (error) {
    if (error instanceof AppUnavailable) return;
    throw error;
  }
  const app = profile.app;
  // Before its commands: Discord takes user-installed commands only from an app with a user install.
  if (install) await admin.apps.syncInstallLink(app, botPermissions(manifest), { userInstall: manifest?.commands?.some((command) => command.userInstall === true) === true });
  try {
    const { entryPoint } = await syncAppCommands(client.rest, app, profile, manifest);
    await admin.apps.setEntryPoint(app, entryPoint);
  } catch (error) {
    if (!(error instanceof DiscordTimeoutError)) {
      await admin.apps.setRegistrationProblem(app, client.generation, registrationDetail(profile.name, error, app))
        .catch(recording => console.error(JSON.stringify({ type: "app_commands_problem_failed", app, error: (recording as Error).message })));
    }
    throw error;
  }
  await admin.apps.setRegistrationProblem(app, client.generation, null);
  if (servers) await syncAppServers(admin, app, await admin.directory.botGuilds(profile.id));
}

/** Each server is independent; a refusal in one must not stop a release reaching the others. */
async function syncAppServers(admin: DiscordAdmin, app: string, guilds: string[]): Promise<void> {
  // The in-memory directory has no persisted page sets.
  if (!admin.directory.serverCommands || !admin.apps) return;
  const { rest } = await admin.apps.client(app);
  let failure: unknown;
  for (const guild of guilds) {
    try { await syncOwnGuildCommands(rest, app, guild, admin.directory); }
    catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
}

/**
 * Create a bot or change its name, description or prefix (a rename renames its command in every guild). Under its own
 * app (as saved, whatever `profile.app` says) there is nothing to register: its commands are the app's own, which
 * carry neither.
 */
export async function saveBotProfile(admin: DiscordAdmin, profile: BotProfile): Promise<SyncResult[]> {
  const manifest = await admin.directory.manifest(profile.id);
  if (manifest) botCommand(profile, manifest);
  await admin.directory.upsertBot(profile);
  return (await admin.directory.bot(profile.id))?.app ? [] : admin.registrar.registerBot(profile.id);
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

/** Where a move's syncs failed, once the move itself was made: `servers` (the shared app's), `app`, or `old app`. */
export type MoveStep = "servers" | "app" | "old app";

/** A move that stands, though a sync after it failed (the first that did); the others were tried all the same. */
export class MoveIncomplete extends Error {
  readonly step: MoveStep;
  override readonly cause: unknown;
  constructor(step: MoveStep, cause: unknown) {
    super(`The bot moved, but syncing its commands (${step}) failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "MoveIncomplete";
    this.step = step;
    this.cause = cause;
  }
}

/**
 * Move a bot to a bring-your-own app (ready, and serving no other bot), or back to the shared app (null). Its commands
 * leave where it was (the app's global commands, or its guild commands under the shared app) and appear where it goes.
 * Throws `BindingConflict` (moving back, when its name or prefix now collides in one of its guilds) or `AppUnavailable`,
 * and nothing changes. The move itself stands once made: every sync after it is tried (the shared app's guilds, the new
 * app, the old app), and `MoveIncomplete` says which failed first. Moving the bot where it already is syncs its
 * commands there again (a resync sends only what differs), which repairs all but the old app's.
 */
export async function moveBot(admin: DiscordAdmin, bot: string, app: Snowflake | null): Promise<SyncResult[]> {
  const before = await admin.directory.bot(bot);
  if (!before) throw new ManifestError([`unknown bot ${bot}`]);
  const manifest = await admin.directory.manifest(bot);
  const failures: MoveIncomplete[] = [];
  const attempt = async <T>(step: MoveStep, sync: () => Promise<T>): Promise<T | undefined> => {
    try { return await sync(); } catch (error) { failures.push(new MoveIncomplete(step, error)); return undefined; }
  };
  let results: SyncResult[] | undefined;
  if ((before.app ?? null) === app) {
    results = await attempt("servers", () => admin.registrar.registerBot(bot));
    await attempt("app", () => syncApp(admin, before, manifest));
  } else {
    if (app) {
      if (!admin.apps) throw new Error("bring-your-own Discord apps are not configured on this server");
      // Refused before anything changes when the app can't be used.
      await admin.apps.client(app);
    }
    await admin.directory.setApp(bot, app);
    results = await attempt("servers", () => admin.registrar.registerBot(bot));
    if (app) await attempt("app", () => syncApp(admin, { ...before, app }, manifest));
    if (before.app) await attempt("old app", () => syncApp(admin, before, null, { install: false }));
  }
  if (failures.length) throw failures[0];
  return results ?? [];
}

/**
 * Add a bot to a guild (or change its channels there: some, or every one, ALL_CHANNELS), and sync that guild's
 * shared-app commands (null for a bot under its own app). Throws `BindingConflict` when its name or prefix collides.
 */
export async function bindBot(admin: DiscordAdmin, bot: string, guild: Snowflake, channels: Snowflake[] | typeof ALL_CHANNELS, options: BindOptions = {}): Promise<SyncResult | null> {
  await admin.directory.bind(bot, guild, channels, options);
  const app = (await admin.directory.bot(bot))?.app;
  if (app) { await syncAppServers(admin, app, [guild]); return null; }
  return admin.registrar.syncGuild(guild, bot);
}

/** Returns null for a bot under its own app (its global commands don't depend on its guilds). */
export async function unbindBot(admin: DiscordAdmin, bot: string, guild: Snowflake): Promise<SyncResult | null> {
  await admin.directory.unbind(bot, guild);
  const app = (await admin.directory.bot(bot))?.app;
  if (app) { await syncAppServers(admin, app, [guild]); return null; }
  return admin.registrar.syncGuild(guild, bot);
}

/**
 * Take a bot out of a server, as its ctx.discord.leaveServer does: under its own app (which serves only it), the app
 * leaves the server; on the shared app, only this bot goes (its binding, and its commands there), and the camel app
 * stays for the server's other bots and anyone adding one later.
 */
export async function leaveGuild(admin: DiscordAdmin, bot: string, guild: Snowflake): Promise<void> {
  const app = (await admin.directory.bot(bot))?.app;
  if (app) {
    if (!admin.apps) throw new Error("bring-your-own Discord apps are not configured on this server");
    const { rest } = await admin.apps.client(app);
    await admin.directory.unbind(bot, guild);
    // A failed cleanup is queued durably. It must not prevent the app from leaving the server.
    await syncAppServers(admin, app, [guild]).catch(error => console.error(JSON.stringify({ type: "leaving_commands_sync_failed", bot, guild, error: (error as Error).message })));
    try {
      await rest.delete(`/users/@me/guilds/${guild}`);
    } catch (error) {
      // Gone already (Unknown Guild): as good.
      if (!(error instanceof DiscordApiError && error.status === 404)) throw error;
    }
  } else await unbindBot(admin, bot, guild);
}

/** Delete a bot: its bindings go, and its commands leave every guild it was in (or its own app). */
export async function removeBot(admin: DiscordAdmin, bot: string): Promise<SyncResult[]> {
  const profile = await admin.directory.bot(bot);
  if (profile?.app) await syncApp(admin, profile, null, { install: false, servers: false });
  const guilds = await admin.directory.removeBot(bot);
  if (profile?.app) { await syncAppServers(admin, profile.app, guilds); return []; }
  const results: SyncResult[] = [];
  for (const guild of guilds) results.push(await admin.registrar.syncGuild(guild, bot));
  return results;
}
