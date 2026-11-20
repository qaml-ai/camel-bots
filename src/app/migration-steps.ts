import type { BotManifest } from "../types.ts";

/**
 * A bot's database steps (manifest.migrations and sharedMigrations), as its databases run them (src/app/event-stores.ts,
 * LocalDb.migrate): each database records the steps it ran (`_camel_migrations`), and every event fails once a version
 * drops or changes one ("Migrations are append-only: an applied migration was removed", "Migration N changed after it
 * was applied"). So a version's lists must start with the live version's, the same text in the same order
 * (`migrationStepsProblem`, checked at save, release and rollback by src/api/bots.ts), and the team can put back the
 * steps a version dropped (`restorePlan`, src/app/migration-repair.ts).
 *
 * Lists are per database, not per manifest field: with storage "server" each server's database runs `migrations` and the
 * bot-wide one runs `sharedMigrations`; with one database it runs `migrations`. A bot moving to server storage keeps its
 * database as the bot-wide one, so its old `migrations` must start its new `sharedMigrations`.
 */

type Steps = Pick<BotManifest, "storage" | "migrations" | "sharedMigrations">;
export type StepsRole = "server" | "base";
export type StepsField = "migrations" | "sharedMigrations";

/** The manifest field a database's steps are in. */
export function stepsField(manifest: Steps, role: StepsRole): StepsField {
  return role === "base" && manifest.storage === "server" ? "sharedMigrations" : "migrations";
}

/**
 * The steps each database runs, as EventStores.migrate does: null when it runs none and checks none (servers without
 * server storage; one database whose manifest has no `migrations` at all). With server storage an absent list is none,
 * and checked.
 */
export function stepsOf(manifest: Steps): Record<StepsRole, string[] | null> {
  const server = manifest.storage === "server";
  return {
    server: server ? manifest.migrations ?? [] : null,
    base: server ? manifest.sharedMigrations ?? [] : manifest.migrations ?? null,
  };
}

/**
 * A version's steps from a row of `manifest->>'storage' as storage, manifest->'migrations' as migrations,
 * manifest->'sharedMigrations' as shared`.
 */
export const stepsRow = (row: { storage?: unknown; migrations?: unknown; shared?: unknown }): Steps => ({
  ...(row.storage === "server" || row.storage === "bot" ? { storage: row.storage } : {}),
  ...(Array.isArray(row.migrations) ? { migrations: row.migrations as string[] } : {}),
  ...(Array.isArray(row.shared) ? { sharedMigrations: row.shared as string[] } : {}),
});

/** Whether `steps` starts with `prefix`, exactly and in order. */
export const startsWith = (steps: readonly string[], prefix: readonly string[]) =>
  prefix.length <= steps.length && prefix.every((step, i) => steps[i] === step);

/**
 * Why `next` can't replace the live version: it drops or changes steps a database already ran. Null when its lists
 * start with the live version's (or nothing is live). Compared with the live version only, so a bot whose older history
 * already conflicts is never stuck. `subject`: what is published ("This version", "Version 3").
 */
export function migrationStepsProblem(live: { version: number; manifest: Steps } | null, next: Steps, subject = "This version"): string | null {
  if (!live) return null;
  const before = stepsOf(live.manifest), after = stepsOf(next);
  const problems: string[] = [];
  for (const role of ["server", "base"] as const) {
    const ran = before[role];
    if (!ran?.length) continue;
    // One database and no `migrations` at all: its events check nothing, so nothing fails. Server storage is never
    // turned off (Bots.storageProblem refuses it first).
    if (after[role] === null && role === "base") continue;
    const steps = after[role] ?? [];
    if (startsWith(steps, ran)) continue;
    const changed = ran.findIndex((step, i) => i < steps.length && steps[i] !== step);
    const where = role === "server" ? "database steps your servers already ran" : live.manifest.storage === "server" ? "shared database steps your bot already ran" : "database steps your bot already ran";
    const count = changed >= 0 ? `step ${changed + 1} of ${ran.length} from v${live.version}`
      : ran.length - steps.length < ran.length ? `${ran.length - steps.length} of ${ran.length} from v${live.version}` : `${ran.length} from v${live.version}`;
    problems.push(`${subject} ${changed >= 0 ? "changes" : "drops"} ${where} (${count}). Keep them first in manifest.${stepsField(next, role)}, the same text and order, and add new ones after them. Version ${live.version} has them.`);
  }
  return problems.length ? problems.join(" ") : null;
}

/**
 * `a`'s lists cut where they stop matching `b`'s, per database, with `a`'s storage: the steps both ran. A list `b`
 * doesn't have (its databases ran none) shares nothing.
 */
export function sharedSteps(a: Steps, b: Steps): Steps {
  const [mine, theirs] = [stepsOf(a), stepsOf(b)];
  const shared: Steps = a.storage ? { storage: a.storage } : {};
  for (const role of ["server", "base"] as const) {
    const own = mine[role], other = theirs[role] ?? [];
    if (own === null) continue;
    let same = 0;
    while (same < own.length && same < other.length && own[same] === other[same]) same++;
    shared[stepsField(a, role)] = own.slice(0, same);
  }
  return shared;
}

/** What the repair puts back on one database's list. */
export interface StepsRestore {
  role: StepsRole;
  /** The live version's field the steps go in. */
  field: StepsField;
  /** How many steps the live version has. */
  live: number;
  /** The whole list after the repair: the live version's, then the steps put back. */
  steps: string[];
  /** The newest version with that list. */
  from: number;
}

export type RestorePlan =
  | { status: "nothing"; live: number; reason: string }
  | { status: "restore"; live: number; restores: StepsRestore[] }
  | { status: "conflict"; live: number; reason: string };

/**
 * The repair's rule (scripts/ops.ts repair migrations): per database, among the bot's other versions, the longest list
 * the live list starts. Those longer lists must agree with one another (each starts the longest): when two differ after
 * the live list, a person decides which one the databases ran. Lists the live one doesn't start are left out: they
 * conflict with what runs now, and no repair takes them. `skip` leaves out one version's list for one database (steps
 * that never ran there).
 */
export function restorePlan(live: { version: number; manifest: Steps }, versions: ReadonlyArray<{ version: number; manifest: Steps }>,
  skip?: (version: number, role: StepsRole) => boolean): RestorePlan {
  const ran = stepsOf(live.manifest);
  const restores: StepsRestore[] = [];
  for (const role of ["server", "base"] as const) {
    const now = ran[role];
    if (now === null) continue;
    const longer = versions
      .filter(entry => entry.version !== live.version && !skip?.(entry.version, role))
      .map(entry => ({ version: entry.version, steps: stepsOf(entry.manifest)[role] }))
      .filter((entry): entry is { version: number; steps: string[] } => !!entry.steps && entry.steps.length > now.length && startsWith(entry.steps, now))
      .sort((a, b) => b.steps.length - a.steps.length || b.version - a.version);
    if (!longer.length) continue;
    const longest = longer[0]!;
    const other = longer.find(entry => !startsWith(longest.steps, entry.steps));
    if (other) {
      const at = other.steps.findIndex((step, i) => longest.steps[i] !== step);
      return {
        status: "conflict", live: live.version,
        reason: `v${longest.version} and v${other.version} have different ${stepsField(live.manifest, role)} after the live version's ${now.length} (step ${at + 1} differs). A person decides which steps the databases ran.`,
      };
    }
    restores.push({ role, field: stepsField(live.manifest, role), live: now.length, steps: longest.steps, from: longest.version });
  }
  return restores.length ? { status: "restore", live: live.version, restores }
    : { status: "nothing", live: live.version, reason: `No other version has more database steps that start with v${live.version}'s.` };
}

/** The live manifest with the steps put back: what the repaired version's manifest must be. */
export function restoredManifest<T extends Steps>(manifest: T, restores: readonly StepsRestore[]): T {
  const next = { ...manifest };
  for (const restore of restores) next[restore.field] = [...restore.steps];
  return next;
}

/**
 * The repair's edit of bot.ts: a block at its end that puts the steps first on the exported manifest, and keeps any
 * the code's own manifest adds after them, so a step added later in the manifest still runs. Bundling and the manifest
 * check (MigrationRepair) prove it worked; a bot.ts without a `manifest` it exports fails them, and nothing is released.
 */
export function restoreEdit(source: string, restores: readonly StepsRestore[], day: string): string {
  const lines = [
    "",
    `// The camelBots team, ${day}: the database steps this bot's databases already ran, put back first. They stay first,`,
    "// the same text and order. Add new steps to the manifest as usual: they run after these.",
  ];
  for (const restore of restores) {
    lines.push("{",
      `  const ran: string[] = ${JSON.stringify(restore.steps, null, 2).replace(/\n/g, "\n  ")};`,
      `  const own: readonly string[] = (manifest as unknown as { ${restore.field}?: readonly string[] }).${restore.field} ?? [];`,
      `  Object.assign(manifest, { ${restore.field}: [...ran, ...own.filter(step => !ran.includes(step))] });`,
      "}");
  }
  return `${source.replace(/\s*$/, "\n")}${lines.join("\n")}\n`;
}

/** A list the team gives for one manifest field (MigrationRepair's `steps`): the whole list, in place of the live version's. */
export interface StepsSet {
  field: StepsField;
  /** The live version's list, which it replaces. */
  replaced: string[];
  /** The whole list after the repair. */
  steps: string[];
}

/**
 * The repair's edit of bot.ts for lists the team gives: a block at its end that sets each list on the exported manifest,
 * in place of the manifest's own. Steps the code's own manifest adds beyond the live version's list are kept after
 * them, as restoreEdit keeps them, so a step added later in the manifest still runs. As with restoreEdit, bundling and
 * the manifest check prove it worked, and the release check (migrationStepsProblem) still refuses a list that drops or
 * changes a step a database ran.
 */
export function setEdit(source: string, sets: readonly StepsSet[], day: string): string {
  const list = (steps: readonly string[]) => JSON.stringify(steps, null, 2).replace(/\n/g, "\n  ");
  const lines = [
    "",
    `// The camelBots team, ${day}: the database steps this bot's databases run, set by the team in place of the manifest's`,
    "// own. They stay first, the same text and order. Add new steps to the manifest as usual: they run after these.",
  ];
  for (const set of sets) {
    lines.push("{",
      `  const set: string[] = ${list(set.steps)};`,
      `  const replaced: string[] = ${list(set.replaced)};`,
      `  const own: readonly string[] = (manifest as unknown as { ${set.field}?: readonly string[] }).${set.field} ?? [];`,
      `  Object.assign(manifest, { ${set.field}: [...set, ...own.filter(step => !set.includes(step) && !replaced.includes(step))] });`,
      "}");
  }
  return `${source.replace(/\s*$/, "\n")}${lines.join("\n")}\n`;
}

/**
 * `manifest`'s steps for one database alone, with its storage: its own list, or `steps` in its place. The other
 * database's list is left out (none to check).
 */
export function stepsFor(manifest: Steps, role: StepsRole, steps?: string[]): Steps {
  const only: Steps = manifest.storage ? { storage: manifest.storage } : {};
  // One database: it is the bot-wide one, and no server database has steps.
  if (role === "server" && manifest.storage !== "server") return only;
  const field = stepsField(manifest, role), list = steps ?? manifest[field];
  if (list) only[field] = list;
  return only;
}

/**
 * SQL over a bot_events row: whether it ran past one database's steps, being ok or failing on something else. Each
 * event runs its server's database's steps first, failing "Database migration failed (<server>)", then the bot-wide
 * one's, failing "(shared)", each committed on its own (src/app/event-stores.ts `prepare`); one without a server (a
 * manifest schedule, a DM) runs only the bot-wide one's. With one database, every event runs its steps as the bot-wide
 * one. The release check (Bots.stepsProblem) and the repair (MigrationRepair.planOf) both go by it.
 */
export const RAN_PAST: Record<StepsRole, string> = {
  server: "guild is not null and (ok or coalesce(error, '') not like 'Database migration failed (%' or error like 'Database migration failed (shared)%')",
  base: "ok or coalesce(error, '') not like 'Database migration failed (%'",
};
