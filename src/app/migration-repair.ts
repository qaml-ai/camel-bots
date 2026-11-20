import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import type { BotManifest } from "../types.ts";
import type { BotChangeKind } from "../api/bot-changes.ts";
import { ApiError } from "../api/http.ts";
import { restoreEdit, restorePlan, restoredManifest, setEdit, stepsRow, type RestorePlan, type StepsField, type StepsRestore, type StepsSet } from "./migration-steps.ts";

/**
 * The team's repair of a bot whose live version dropped database steps its databases already ran (src/app/migration-steps.ts),
 * so every event there fails ("Migrations are append-only: an applied migration was removed"). Operator-only: POST
 * /ops/repair/migrations, `scripts/ops.ts repair migrations`, the ops MCP's `repair_migrations` (src/ops/api.ts, mcp.ts).
 *
 * The steps to put back follow restorePlan's rule, among the versions that were ever live. The new version is the live version's files with one block added at
 * the end of bot.ts (restoreEdit), released as any version is: typecheck, bundle, the storage and steps checks, the
 * release's own (Bots.releaseSources), never touching the saved code or camel-builder's draft. Its built manifest must be
 * the live one with only the steps changed, or nothing is released. bot_changes records it as the team's
 * ("migrations_restored", with the reason, which its owner never sees).
 *
 * A dry run says what would change. For one bot it also runs the checks on the edited code; with no bot named it applies
 * the rule alone to every bot failing on its steps in the last day (`scan`).
 *
 * A step a version edited after its databases ran it (cake's whitespace, drdoombot's added column) is beyond the rule: no
 * version has the right list. Then an operator gives the exact lists (`steps`): each replaces the live version's list
 * for that field, and the rest goes as above (the edit, the checks, the manifest compared, the release, the record). The
 * release check (Bots.stepsProblem) still refuses a list that drops or changes a step a database ran.
 */

/**
 * Errors a database gives when a version dropped or changed a step it ran (LocalDb.migrate), in the last day: a week of
 * every bot's events takes longer than production's 30 s statement limit (60 s on 2026-11-20); a day takes under one.
 * A bot with dropped steps fails every event in the servers that ran them, so a day finds the ones that matter.
 */
const FAILED_SQL = `not ok and at > now() - interval '24 hours'
  and (error like '%Migrations are append-only%' or error like '%changed after it was applied%')`;

/**
 * Whether version `v` was ever live, so its steps may have run: it is live, it was live when a later version was made
 * (parent_version), or bot_changes recorded it going live. A version whose publish failed is none of these, and its
 * steps are never put back.
 */
const WAS_LIVE_SQL = `(v.version = (select version from bot_releases where bot = v.bot)
  or exists (select 1 from bot_versions c where c.bot = v.bot and c.parent_version = v.version)
  or exists (select 1 from bot_changes h where h.bot = v.bot and h.kind in ('released', 'rolled_back', 'migrations_restored') and h.detail->>'version' = v.version::text))`;

type Steps = Pick<BotManifest, "storage" | "migrations" | "sharedMigrations">;

export interface MigrationRepairDeps {
  db: Db;
  /** Bots' check (bundle, typecheck, storage and steps checks) and its release of explicit sources. */
  bots: {
    checkDraft(draft: { files: Record<string, string>; problems: []; ignored: [] }, bot: string): Promise<{ ok: boolean; manifest?: BotManifest; problems: Array<{ message: string }> }>;
    releaseSources(bot: string, files: Record<string, string>, options: {
      expectedVersion: number; change: { kind: BotChangeKind; detail: Record<string, unknown> }; checkManifest: (manifest: BotManifest) => void;
    }): Promise<{ version: number; publishWarning?: string }>;
  };
  /** A version's files (Drafts.version): null when its source was not recorded. */
  sources(bot: string, version: number): Promise<Record<string, string> | null>;
  now?: () => Date;
}

export interface RepairView {
  bot: string;
  name: string | null;
  owner: string | null;
  /** The live version (null: never released). */
  live: number | null;
  /**
   * restorable: a dry run that would put steps back (or set the given lists); restored: put back (or set) as `version`;
   * nothing: no version has more (or the given lists are the live version's); conflict: two longer lists differ (a
   * person decides); refused: the edit or a check failed (`problems`); not_live.
   */
  status: "restorable" | "restored" | "nothing" | "conflict" | "refused" | "not_live";
  reason?: string;
  /** Per list: how many steps the live version has, how many after the repair, and the version they come from. */
  restores?: Array<{ field: StepsField; live: number; restored: number; from: number }>;
  /** With `steps` given, in place of restores: per list given, how many steps the live version has, and how many it sets. */
  sets?: Array<{ field: StepsField; live: number; set: number }>;
  /** Events that failed with a migration error in the last 24 hours (as recorded), and the servers they were in. */
  failures24h: number;
  failingServers?: string[];
  problems?: string[];
  /** The repaired version. */
  version?: number;
  publishWarning?: string;
}

export interface RepairBy { by: string; via: string; reason?: string }

/** The exact lists an operator gives (MigrationRepair.repair's `steps`): each replaces the live version's, only for the fields given. */
export interface GivenSteps { migrations?: string[]; sharedMigrations?: string[] }
const GIVEN_FIELDS = ["migrations", "sharedMigrations"] as const;
export const MAX_GIVEN_STEPS = 500, MAX_STEP_LENGTH = 50_000;

/**
 * `value` as GivenSteps, or why it isn't: an object with `migrations`, `sharedMigrations` or both, each a list of SQL
 * steps (not blank). Step text is kept byte for byte: never trimmed.
 */
export function givenSteps(value: unknown): GivenSteps | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "steps: an object with migrations, sharedMigrations or both";
  const keys = Object.keys(value);
  if (!keys.length || keys.some(key => !(GIVEN_FIELDS as readonly string[]).includes(key))) return "steps: only migrations and sharedMigrations, at least one";
  for (const field of GIVEN_FIELDS) {
    const list = (value as Record<string, unknown>)[field];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_GIVEN_STEPS || list.some(step => typeof step !== "string" || !step.trim() || step.length > MAX_STEP_LENGTH)) {
      return `steps.${field}: a list of at most ${MAX_GIVEN_STEPS} SQL steps, none blank or longer than ${MAX_STEP_LENGTH} characters`;
    }
  }
  return value as GivenSteps;
}

const steps = stepsRow;
const normal = (manifest: unknown) => JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
/** The top-level fields two manifests differ in. */
const differs = (a: unknown, b: unknown) => {
  const [x, y] = [normal(a), normal(b)];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(key => !isDeepStrictEqual(x[key], y[key])).sort();
};
const summary = (restores: readonly StepsRestore[]) => restores.map(restore => ({ field: restore.field, live: restore.live, restored: restore.steps.length, from: restore.from }));

export class MigrationRepair {
  private readonly deps: MigrationRepairDeps;
  constructor(deps: MigrationRepairDeps) { this.deps = deps; }

  /**
   * restorePlan, without a version's longer list for a database when none of its recorded events got past that
   * database's steps (a step SQLite refused, say): they never ran there, so they are never put back. Each event runs a
   * server's steps, then the bot-wide database's, each committed on its own (src/app/event-stores.ts), so a failure on the
   * bot-wide one ("(shared)") comes after the server's steps ran. A version with no recorded events still counts.
   */
  private async planOf(bot: string, live: { version: number; manifest: Steps }, versions: Array<{ version: number; manifest: Steps }>): Promise<RestorePlan> {
    const longer = versions.filter(entry => restorePlan(live, [entry]).status === "restore").map(entry => entry.version);
    if (!longer.length) return restorePlan(live, versions);
    const { rows } = await this.deps.db.query(`select version,
        bool_or(ok or coalesce(error, '') not like 'Database migration failed (%') as base,
        bool_or(ok or coalesce(error, '') not like 'Database migration failed (%' or error like 'Database migration failed (shared)%') as server
      from bot_events where bot = $1 and version = any($2::int[]) group by version`, [bot, longer]);
    const ran = new Map(rows.map(row => [row.version as number, { server: row.server as boolean, base: row.base as boolean }]));
    return restorePlan(live, versions, (version, role) => ran.get(version)?.[role] === false);
  }

  /**
   * One bot: what the rule puts back, or with `steps` the lists given, and with `dryRun` false, the repaired version
   * released.
   */
  async repair(bot: string, options: { dryRun: boolean; steps?: GivenSteps } & RepairBy): Promise<RepairView> {
    const { db } = this.deps;
    const given = options.steps === undefined ? undefined : givenSteps(options.steps);
    if (typeof given === "string") throw new ApiError(400, "invalid_steps", given);
    const { rows: [about] } = await db.query(`select b.bot, d.name, b.owner, r.version as live, v.manifest
      from app_bots b left join discord_bots d using (bot) left join bot_releases r using (bot)
      left join bot_versions v on v.bot = r.bot and v.version = r.version where b.bot = $1`, [bot]);
    if (!about) throw new ApiError(404, "not_found", `No bot ${bot}`);
    const { rows: [failed] } = await db.query(`select count(*)::int as n, coalesce(array_agg(distinct guild) filter (where guild is not null), '{}') as guilds
      from bot_events where bot = $1 and ${FAILED_SQL}`, [bot]);
    const view: RepairView = { bot, name: about.name ?? null, owner: about.owner ?? null, live: about.live ?? null, status: "nothing",
      failures24h: failed?.n ?? 0, failingServers: (failed?.guilds ?? []) as string[] };
    if (about.live === null || about.live === undefined) return { ...view, status: "not_live", reason: "The bot was never released." };
    const live = about.manifest as BotManifest;

    // What changes: the given lists, or the rule's plan.
    let change: { said: Pick<RepairView, "restores" | "sets">; expected: BotManifest; edit: (source: string, day: string) => string; detail: Record<string, unknown>; what: string };
    if (given) {
      if (given.sharedMigrations && live.storage !== "server") {
        throw new ApiError(400, "invalid_steps", `steps.sharedMigrations: v${about.live} has one database, which runs migrations (sharedMigrations is for server storage).`);
      }
      const sets: StepsSet[] = GIVEN_FIELDS.filter(field => given[field]).map(field => ({ field, replaced: [...live[field] ?? []], steps: [...given[field]!] }));
      const said = { sets: sets.map(set => ({ field: set.field, live: set.replaced.length, set: set.steps.length })) };
      if (sets.every(set => isDeepStrictEqual(set.steps, set.replaced) && live[set.field] !== undefined)) {
        return { ...view, ...said, reason: `The given steps are v${about.live}'s already.` };
      }
      change = { said, expected: { ...live, ...Object.fromEntries(sets.map(set => [set.field, [...set.steps]])) }, edit: (source, day) => setEdit(source, sets, day),
        // Per list given, its step count before and after (bot_changes keeps two levels of detail).
        detail: { set: true, ...Object.fromEntries(sets.map(set => [set.field, { from: set.replaced.length, to: set.steps.length }])) }, what: "the given steps" };
    } else {
      const { rows } = await db.query(`select v.version, v.manifest->>'storage' as storage, v.manifest->'migrations' as migrations,
        v.manifest->'sharedMigrations' as shared from bot_versions v where v.bot = $1 and ${WAS_LIVE_SQL} order by v.version`, [bot]);
      const plan = await this.planOf(bot, { version: about.live, manifest: live }, rows.map(row => ({ version: row.version as number, manifest: steps(row) })));
      if (plan.status !== "restore") return { ...view, status: plan.status, reason: plan.reason };
      change = { said: { restores: summary(plan.restores) }, expected: restoredManifest(live, plan.restores), edit: (source, day) => restoreEdit(source, plan.restores, day),
        detail: { from: plan.restores.map(restore => restore.from), steps: plan.restores.reduce((sum, restore) => sum + restore.steps.length - restore.live, 0) },
        what: "the steps put back" };
    }
    const refused = (reason: string, problems?: string[]): RepairView => ({ ...view, status: "refused", ...change.said, reason, ...(problems ? { problems } : {}) });

    const files = await this.deps.sources(bot, about.live);
    if (!files) return refused(`v${about.live}'s source was not recorded, so it can't be edited.`);
    if (typeof files["bot.ts"] !== "string") return refused(`v${about.live} has no bot.ts.`);
    const day = (this.deps.now?.() ?? new Date()).toISOString().slice(0, 10);
    const edited = { ...files, "bot.ts": change.edit(files["bot.ts"], day) };
    const unexpected = (manifest: BotManifest | undefined) => {
      const fields = manifest ? differs(manifest, change.expected) : ["(none)"];
      return fields.length ? `The edited code's manifest is not v${about.live}'s with ${change.what} (it differs in ${fields.join(", ")}). A person decides.` : null;
    };
    const checked = await this.deps.bots.checkDraft({ files: edited, problems: [], ignored: [] }, bot);
    if (!checked.ok) return refused("The edited code fails the checks: nothing was released.", checked.problems.slice(0, 5).map(problem => problem.message.split("\n")[0]!));
    const wrong = unexpected(checked.manifest);
    if (wrong) return refused(wrong);
    if (options.dryRun) return { ...view, status: "restorable", ...change.said };

    const released = await this.deps.bots.releaseSources(bot, edited, {
      expectedVersion: about.live,
      // Checked again on the build the release makes, before its version is made.
      checkManifest: manifest => { const problem = unexpected(manifest); if (problem) throw new ApiError(409, "manifest_unexpected", problem); },
      change: { kind: "migrations_restored", detail: { byTeam: true, by: options.by, ...change.detail, ...(options.reason ? { reason: options.reason } : {}) } },
    });
    return { ...view, status: "restored", ...change.said, version: released.version, ...(released.publishWarning ? { publishWarning: released.publishWarning } : {}) };
  }

  /**
   * Every bot failing on its database steps in the last day, by the rule alone (no code is read or built): those it
   * would put steps back on, those whose longer lists conflict, and those it can't fix. Changes nothing. Only those
   * bots' versions are read: checking every version's manifest for steps takes longer than the 30 s statement limit
   * (44 s for 50,835 versions on 2026-11-20). A bot whose dropped steps fail nothing today isn't listed.
   */
  async scan(): Promise<{ dryRun: true; scanned: number; bots: RepairView[]; unfixed: RepairView[] }> {
    const { db } = this.deps;
    const { rows: failedRows } = await db.query(`select bot, count(*)::int as n, coalesce(array_agg(distinct guild) filter (where guild is not null), '{}') as guilds
      from bot_events where ${FAILED_SQL} group by bot`);
    const failures = new Map(failedRows.map(row => [row.bot as string, { n: row.n as number, guilds: row.guilds as string[] }]));
    const { rows } = await db.query(`select v.bot, v.version, v.manifest->>'storage' as storage, v.manifest->'migrations' as migrations,
        v.manifest->'sharedMigrations' as shared, r.version as live, d.name, b.owner, ${WAS_LIVE_SQL} as was_live
      from bot_versions v join bot_releases r using (bot) join app_bots b using (bot) left join discord_bots d using (bot)
      where v.bot = any($1::text[])
      order by v.bot, v.version`, [[...failures.keys()]]);
    const byBot = new Map<string, typeof rows>();
    for (const row of rows) byBot.set(row.bot, [...(byBot.get(row.bot) ?? []), row]);
    const bots: RepairView[] = [], unfixed: RepairView[] = [];
    for (const [bot, failed] of failures) {
      const versions = byBot.get(bot) ?? [];
      const live = versions.find(row => row.version === row.live);
      let about = versions[0];
      if (!about) ({ rows: [about] } = await db.query("select d.name, b.owner, r.version as live from app_bots b left join discord_bots d using (bot) left join bot_releases r using (bot) where b.bot = $1", [bot]));
      const view: RepairView = { bot, name: about?.name ?? null, owner: about?.owner ?? null, live: about?.live ?? null, status: "nothing",
        failures24h: failed.n, failingServers: failed.guilds };
      if (!live || !versions.some(row => Array.isArray(row.migrations) || Array.isArray(row.shared))) {
        unfixed.push({ ...view, reason: live ? "None of its versions has database steps." : "It has no live version." });
        continue;
      }
      const wasLive = versions.filter(row => row.was_live).map(row => ({ version: row.version as number, manifest: steps(row) }));
      const plan = await this.planOf(bot, { version: live.version, manifest: steps(live) }, wasLive);
      if (plan.status === "restore") bots.push({ ...view, status: "restorable", restores: summary(plan.restores) });
      else if (plan.status === "conflict") bots.push({ ...view, status: "conflict", reason: plan.reason });
      else unfixed.push({ ...view, reason: plan.reason });
    }
    const order = (a: RepairView, b: RepairView) => b.failures24h - a.failures24h || a.bot.localeCompare(b.bot);
    return { dryRun: true, scanned: failures.size, bots: bots.sort(order), unfixed: unfixed.sort(order) };
  }
}
