import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import type { BotManifest } from "../types.ts";
import type { BotChangeKind } from "../api/bot-changes.ts";
import { ApiError } from "../api/http.ts";
import { restoreEdit, restorePlan, restoredManifest, stepsRow, type RestorePlan, type StepsField, type StepsRestore } from "./migration-steps.ts";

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
 * A dry run says what would change. For one bot it also runs the checks on the edited code; for every bot (no bot
 * named) it applies the rule alone, with each bot's recent migration failures.
 */

/** Errors a database gives when a version dropped or changed a step it ran (LocalDb.migrate). */
const FAILED_SQL = `not ok and at > now() - interval '7 days'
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
   * restorable: a dry run that would put steps back; restored: put back as `version`; nothing: no version has more;
   * conflict: two longer lists differ (a person decides); refused: the edit or a check failed (`problems`); not_live.
   */
  status: "restorable" | "restored" | "nothing" | "conflict" | "refused" | "not_live";
  reason?: string;
  /** Per list: how many steps the live version has, how many after the repair, and the version they come from. */
  restores?: Array<{ field: StepsField; live: number; restored: number; from: number }>;
  /** Events that failed with a migration error in the last 7 days (as recorded), and the servers they were in. */
  failures7d: number;
  failingServers?: string[];
  problems?: string[];
  /** The repaired version. */
  version?: number;
  publishWarning?: string;
}

export interface RepairBy { by: string; via: string; reason?: string }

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

  /** One bot: what the rule puts back, and with `dryRun` false, the repaired version released. */
  async repair(bot: string, options: { dryRun: boolean } & RepairBy): Promise<RepairView> {
    const { db } = this.deps;
    const { rows: [about] } = await db.query(`select b.bot, d.name, b.owner, r.version as live, v.manifest
      from app_bots b left join discord_bots d using (bot) left join bot_releases r using (bot)
      left join bot_versions v on v.bot = r.bot and v.version = r.version where b.bot = $1`, [bot]);
    if (!about) throw new ApiError(404, "not_found", `No bot ${bot}`);
    const { rows: [failed] } = await db.query(`select count(*)::int as n, coalesce(array_agg(distinct guild) filter (where guild is not null), '{}') as guilds
      from bot_events where bot = $1 and ${FAILED_SQL}`, [bot]);
    const view: RepairView = { bot, name: about.name ?? null, owner: about.owner ?? null, live: about.live ?? null, status: "nothing",
      failures7d: failed?.n ?? 0, failingServers: (failed?.guilds ?? []) as string[] };
    if (about.live === null || about.live === undefined) return { ...view, status: "not_live", reason: "The bot was never released." };
    const { rows } = await db.query(`select v.version, v.manifest->>'storage' as storage, v.manifest->'migrations' as migrations,
      v.manifest->'sharedMigrations' as shared from bot_versions v where v.bot = $1 and ${WAS_LIVE_SQL} order by v.version`, [bot]);
    const plan = await this.planOf(bot, { version: about.live, manifest: about.manifest as Steps }, rows.map(row => ({ version: row.version as number, manifest: steps(row) })));
    if (plan.status !== "restore") return { ...view, status: plan.status, reason: plan.reason };
    const restores = summary(plan.restores);
    const refused = (reason: string, problems?: string[]): RepairView => ({ ...view, status: "refused", restores, reason, ...(problems ? { problems } : {}) });

    const files = await this.deps.sources(bot, about.live);
    if (!files) return refused(`v${about.live}'s source was not recorded, so it can't be edited.`);
    if (typeof files["bot.ts"] !== "string") return refused(`v${about.live} has no bot.ts.`);
    const day = (this.deps.now?.() ?? new Date()).toISOString().slice(0, 10);
    const edited = { ...files, "bot.ts": restoreEdit(files["bot.ts"], plan.restores, day) };
    const expected = restoredManifest(about.manifest as BotManifest, plan.restores);
    const unexpected = (manifest: BotManifest | undefined) => {
      const fields = manifest ? differs(manifest, expected) : ["(none)"];
      return fields.length ? `The edited code's manifest is not v${about.live}'s with the steps put back (it differs in ${fields.join(", ")}). A person decides.` : null;
    };
    const checked = await this.deps.bots.checkDraft({ files: edited, problems: [], ignored: [] }, bot);
    if (!checked.ok) return refused("The edited code fails the checks: nothing was released.", checked.problems.slice(0, 5).map(problem => problem.message.split("\n")[0]!));
    const wrong = unexpected(checked.manifest);
    if (wrong) return refused(wrong);
    if (options.dryRun) return { ...view, status: "restorable", restores };

    const released = await this.deps.bots.releaseSources(bot, edited, {
      expectedVersion: about.live,
      // Checked again on the build the release makes, before its version is made.
      checkManifest: manifest => { const problem = unexpected(manifest); if (problem) throw new ApiError(409, "manifest_unexpected", problem); },
      change: { kind: "migrations_restored", detail: {
        byTeam: true, by: options.by, from: plan.restores.map(restore => restore.from), steps: plan.restores.reduce((sum, restore) => sum + restore.steps.length - restore.live, 0),
        ...(options.reason ? { reason: options.reason } : {}),
      } },
    });
    return { ...view, status: "restored", restores, version: released.version, ...(released.publishWarning ? { publishWarning: released.publishWarning } : {}) };
  }

  /**
   * Every bot with database steps, by the rule alone (no code is read or built): those it would put steps back on, those
   * whose longer lists conflict, and those failing with migration errors it can't fix. Changes nothing.
   */
  async scan(): Promise<{ dryRun: true; scanned: number; bots: RepairView[]; unfixed: RepairView[] }> {
    const { db } = this.deps;
    const { rows } = await db.query(`select v.bot, v.version, v.manifest->>'storage' as storage, v.manifest->'migrations' as migrations,
        v.manifest->'sharedMigrations' as shared, r.version as live, d.name, b.owner
      from bot_versions v join bot_releases r using (bot) join app_bots b using (bot) left join discord_bots d using (bot)
      where v.bot in (select bot from bot_versions where manifest ? 'migrations' or manifest ? 'sharedMigrations') and ${WAS_LIVE_SQL}
      order by v.bot, v.version`);
    const { rows: failedRows } = await db.query(`select bot, count(*)::int as n, coalesce(array_agg(distinct guild) filter (where guild is not null), '{}') as guilds
      from bot_events where ${FAILED_SQL} group by bot`);
    const failures = new Map(failedRows.map(row => [row.bot as string, { n: row.n as number, guilds: row.guilds as string[] }]));
    const byBot = new Map<string, typeof rows>();
    for (const row of rows) byBot.set(row.bot, [...(byBot.get(row.bot) ?? []), row]);
    const bots: RepairView[] = [], unfixed: RepairView[] = [];
    for (const [bot, versions] of byBot) {
      const first = versions[0]!;
      const live = versions.find(row => row.version === first.live);
      if (!live) continue;
      const plan = await this.planOf(bot, { version: live.version, manifest: steps(live) }, versions.map(row => ({ version: row.version as number, manifest: steps(row) })));
      const failed = failures.get(bot);
      const view: RepairView = { bot, name: first.name ?? null, owner: first.owner ?? null, live: live.version, status: "nothing",
        failures7d: failed?.n ?? 0, ...(failed ? { failingServers: failed.guilds } : {}) };
      if (plan.status === "restore") bots.push({ ...view, status: "restorable", restores: summary(plan.restores) });
      else if (plan.status === "conflict") bots.push({ ...view, status: "conflict", reason: plan.reason });
      else if (failed) unfixed.push({ ...view, reason: plan.reason });
    }
    // Failing bots whose versions never had steps aren't in the first query; they are what the repair can't fix either.
    for (const [bot, failed] of failures) {
      if (byBot.has(bot)) continue;
      const { rows: [about] } = await db.query("select d.name, b.owner, r.version as live from app_bots b left join discord_bots d using (bot) left join bot_releases r using (bot) where b.bot = $1", [bot]);
      unfixed.push({ bot, name: about?.name ?? null, owner: about?.owner ?? null, live: about?.live ?? null, status: "nothing",
        reason: "None of its versions has database steps.", failures7d: failed.n, failingServers: failed.guilds });
    }
    const order = (a: RepairView, b: RepairView) => b.failures7d - a.failures7d || a.bot.localeCompare(b.bot);
    return { dryRun: true, scanned: byBot.size, bots: bots.sort(order), unfixed: unfixed.sort(order) };
  }
}
