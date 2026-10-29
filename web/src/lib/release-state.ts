import type { Bot, Version } from "@/api";

/**
 * What runs in Discord, from the bot and its versions, which are separate queries: after a publish in another tab one
 * can be fresher than the other (issue #453: v3 shown both Live and Not published, and Publish changes offered for it).
 * Every release is a newer version (a rollback makes a new one too), so the newer of the two is the fresher.
 */
export function liveVersion(bot: Pick<Bot, "releasedVersion">, versions: readonly Pick<Version, "version" | "released">[] | undefined): number | null {
  const listed = listedLive(versions);
  return listed === null ? bot.releasedVersion : Math.max(listed, bot.releasedVersion ?? 0);
}

/** The version the list marks released, or null. */
const listedLive = (versions: readonly Pick<Version, "version" | "released">[] | undefined) => versions?.find((version) => version.released)?.version ?? null;

/** Whether the bot's record is behind its versions: they mark a newer version released than the bot says. */
export function botBehind(bot: Pick<Bot, "releasedVersion">, versions: readonly Pick<Version, "version" | "released">[] | undefined): boolean {
  const listed = listedLive(versions);
  return listed !== null && listed > (bot.releasedVersion ?? 0);
}

/** Whether the versions are behind the bot's record: it says a newer version is live than they mark (or none is). */
export function versionsBehind(bot: Pick<Bot, "releasedVersion">, versions: readonly Pick<Version, "version" | "released">[] | undefined): boolean {
  if (!versions || bot.releasedVersion === null) return false;
  return (listedLive(versions) ?? 0) < bot.releasedVersion;
}

/** A version made but not live: newer than the live one (a release that didn't go out). Never the live one itself. */
export function notPublished(version: Pick<Version, "version" | "released">, live: number | null): boolean {
  return live !== null && version.version > live;
}

/**
 * What publishing would change: versions not published yet, and the draft when it changed. A bot record behind its
 * versions (another tab published) has a stale draftChanged, about the old live version: only the versions count
 * until it is read again.
 */
export function pendingChanges(bot: Pick<Bot, "releasedVersion" | "draftChanged">, versions: readonly Pick<Version, "version" | "released">[] | undefined): number {
  const live = liveVersion(bot, versions);
  const newer = versions?.filter((version) => notPublished(version, live)).length ?? 0;
  return bot.draftChanged && !botBehind(bot, versions) ? Math.max(newer, 1) : newer;
}
