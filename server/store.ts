import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { starter, digest, type Bot } from "./domain.ts";
import {
  currentLaunchApproval,
  type LaunchApproval,
} from "../scripts/launch-config.ts";
import { assertNoMaintenance } from "../scripts/maintenance.ts";
import { ProductQuotas, type ProductQuotaPolicy } from "./product-quotas.ts";
export class Store {
  db: DatabaseSync;
  quotas: ProductQuotas;
  constructor(path: string, productPolicy?: ProductQuotaPolicy) {
    assertNoMaintenance(dirname(path));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=32768; PRAGMA journal_size_limit=4194304; CREATE TABLE IF NOT EXISTS bots(id TEXT PRIMARY KEY,owner TEXT NOT NULL,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,owner TEXT NOT NULL,csrf TEXT NOT NULL,expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS budgets(owner TEXT NOT NULL,day TEXT NOT NULL,builds INTEGER NOT NULL,PRIMARY KEY(owner,day)); CREATE TABLE IF NOT EXISTS operations(bot TEXT NOT NULL, id TEXT NOT NULL,result TEXT NOT NULL, PRIMARY KEY(bot,id)); CREATE TABLE IF NOT EXISTS auth_challenges(id TEXT PRIMARY KEY,json TEXT NOT NULL,expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS accounts(owner TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS public_usage(owner TEXT NOT NULL,day TEXT NOT NULL,n INTEGER NOT NULL,PRIMARY KEY(owner,day));`,
    );
    chmodSync(path, 0o600);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS model_reservations(launch TEXT NOT NULL,owner TEXT NOT NULL,bot TEXT NOT NULL,operation TEXT NOT NULL,day TEXT NOT NULL,cents INTEGER NOT NULL,PRIMARY KEY(launch,bot,operation))",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS model_reservation_refunds(launch TEXT NOT NULL,bot TEXT NOT NULL,operation TEXT NOT NULL,reason TEXT NOT NULL,proof TEXT NOT NULL,PRIMARY KEY(launch,bot,operation))",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS bot_deletions(bot TEXT PRIMARY KEY,owner TEXT NOT NULL,json TEXT NOT NULL)",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS model_reported_usage(launch TEXT NOT NULL,bot TEXT NOT NULL,operation TEXT NOT NULL,run TEXT,status TEXT NOT NULL,own_usd REAL,subagent_usd REAL,reported_cents INTEGER,PRIMARY KEY(launch,bot,operation))",
    );
    this.quotas = new ProductQuotas(this.db, productPolicy);
  }
  reserveModelBuild(
    a: LaunchApproval,
    owner: string,
    bot: string,
    operation: string,
    now = Date.now(),
  ) {
    currentLaunchApproval(a, now);
    const day = new Date(now).toISOString().slice(0, 10),
      launch = a.host.previewId;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        this.db
          .prepare(
            "SELECT 1 FROM model_reservations WHERE launch=? AND bot=? AND operation=?",
          )
          .get(launch, bot, operation)
      )
        throw Error(
          "This build was already reserved; reconcile an uncertain result before retrying",
        );
      const counts = this.db
        .prepare(
          "SELECT coalesce(sum(CASE WHEN substr(day,1,7)=? THEN max(cents,coalesce(u.reported_cents,0)) ELSE 0 END),0) cents,coalesce(sum(day=?),0) daily,coalesce(sum(day=? AND owner=?),0) account FROM model_reservations AS r LEFT JOIN model_reported_usage u ON u.launch=r.launch AND u.bot=r.bot AND u.operation=r.operation WHERE r.launch=? AND NOT EXISTS(SELECT 1 FROM model_reservation_refunds AS f WHERE f.launch=r.launch AND f.bot=r.bot AND f.operation=r.operation)",
        )
        .get(day.slice(0, 7), day, day, owner, launch) as {
        cents: number;
        daily: number;
        account: number;
      };
      const profile = this.quotas.effective(owner, now);
      if (counts.cents + a.inference.perRunCents > a.inference.totalCents)
        throw Object.assign(
          Error(
            "Monthly model spending reservation allowance reached; paid build not started",
          ),
          { statusCode: 429 },
        );
      const limit = this.quotas.policy
        ? profile.buildsPerDay
        : a.inference.accountRunsPerDay;
      if (
        (limit !== null && counts.account >= limit) ||
        (!this.quotas.policy && counts.daily >= a.inference.globalRunsPerDay)
      )
        throw Object.assign(
          Error(
            this.quotas.policy
              ? "Daily product build quota reached; paid build not started"
              : "Approved model build allowance reached; paid build not started",
          ),
          { statusCode: 429 },
        );
      this.db
        .prepare("INSERT INTO model_reservations VALUES(?,?,?,?,?,?)")
        .run(launch, owner, bot, operation, day, a.inference.perRunCents);
      this.quotas.record(owner, "builds", now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  recordModelUsage(
    bot: Bot,
    operation: string,
    run: {
      id?: string;
      status?: string;
      usage?: { costUsd: number; subagentCostUsd?: number } | null;
    },
  ) {
    const row = this.db
      .prepare(
        "SELECT launch FROM model_reservations WHERE bot=? AND owner=? AND operation=?",
      )
      .get(bot.id, bot.owner, operation) as { launch: string } | undefined;
    if (!row) return;
    const cost = run.usage?.costUsd,
      children = run.usage?.subagentCostUsd ?? 0;
    const known =
      typeof cost === "number" &&
      Number.isFinite(cost) &&
      cost >= 0 &&
      Number.isFinite(children) &&
      children >= 0 &&
      cost + children <= 100000;
    const reported = known ? Math.ceil((cost! + children) * 100) : null;
    const id =
      typeof run.id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(run.id)
        ? run.id
        : null;
    const status = ["completed", "failed", "input_required"].includes(
      run.status || "",
    )
      ? run.status!
      : "unknown";
    const old = this.db
      .prepare(
        "SELECT run,reported_cents FROM model_reported_usage WHERE launch=? AND bot=? AND operation=?",
      )
      .get(row.launch, bot.id, operation) as
      { run: string | null; reported_cents: number | null } | undefined;
    if (old && old.run !== id)
      throw Error("Model usage receipt belongs to a different run");
    this.db
      .prepare(
        "INSERT INTO model_reported_usage VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(launch,bot,operation) DO UPDATE SET status=excluded.status,own_usd=CASE WHEN excluded.reported_cents IS NOT NULL AND (model_reported_usage.reported_cents IS NULL OR excluded.reported_cents>=model_reported_usage.reported_cents) THEN excluded.own_usd ELSE model_reported_usage.own_usd END,subagent_usd=CASE WHEN excluded.reported_cents IS NOT NULL AND (model_reported_usage.reported_cents IS NULL OR excluded.reported_cents>=model_reported_usage.reported_cents) THEN excluded.subagent_usd ELSE model_reported_usage.subagent_usd END,reported_cents=CASE WHEN model_reported_usage.reported_cents IS NULL THEN excluded.reported_cents WHEN excluded.reported_cents IS NULL THEN model_reported_usage.reported_cents ELSE max(model_reported_usage.reported_cents,excluded.reported_cents) END",
      )
      .run(
        row.launch,
        bot.id,
        operation,
        id,
        status,
        known ? cost! : null,
        known ? children : null,
        reported,
      );
  }
  accountQuota(owner: string, launch?: LaunchApproval, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10),
      month = day.slice(0, 7);
    const money = launch
      ? this.db
          .prepare(
            "SELECT count(*) reservations,coalesce(sum(r.cents),0) reservedCents,count(u.reported_cents) reportedRuns,sum(u.own_usd+u.subagent_usd) providerReportedUSD FROM model_reservations r LEFT JOIN model_reported_usage u ON u.launch=r.launch AND u.bot=r.bot AND u.operation=r.operation WHERE r.launch=? AND substr(r.day,1,7)=? AND r.owner=? AND NOT EXISTS(SELECT 1 FROM model_reservation_refunds f WHERE f.launch=r.launch AND f.bot=r.bot AND f.operation=r.operation)",
          )
          .get(launch.host.previewId, month, owner)
      : undefined;
    const shared = launch
      ? (this.db
          .prepare(
            "SELECT coalesce(sum(max(r.cents,coalesce(u.reported_cents,0))),0) cents FROM model_reservations r LEFT JOIN model_reported_usage u ON u.launch=r.launch AND u.bot=r.bot AND u.operation=r.operation WHERE r.launch=? AND substr(r.day,1,7)=? AND NOT EXISTS(SELECT 1 FROM model_reservation_refunds f WHERE f.launch=r.launch AND f.bot=r.bot AND f.operation=r.operation)",
          )
          .get(launch.host.previewId, month) as { cents: number })
      : undefined;
    const usage = this.quotas.usage(owner, now);
    const historicalOperations = this.db
      .prepare("SELECT n FROM public_usage WHERE owner=? AND day=?")
      .get(owner, day) as { n: number } | undefined;
    const historicalBuilds = launch
      ? (this.db
          .prepare(
            "SELECT count(*) n FROM model_reservations r WHERE launch=? AND owner=? AND day=? AND NOT EXISTS(SELECT 1 FROM model_reservation_refunds f WHERE f.launch=r.launch AND f.bot=r.bot AND f.operation=r.operation)",
          )
          .get(launch.host.previewId, owner, day) as { n: number })
      : undefined;
    return {
      product: this.quotas.effective(owner, now),
      usageToday: {
        ...usage,
        operations: historicalOperations?.n ?? 0,
        ...(historicalBuilds ? { builds: historicalBuilds.n } : {}),
      },
      period: "UTC calendar day",
      spending: launch
        ? {
            period: "UTC calendar month",
            perRunReservedCents: launch.inference.perRunCents,
            sharedMonthlyLimitCents: launch.inference.totalCents,
            sharedMonthlyGuardChargeCents: shared!.cents,
            accountMonth: money,
            actualInvoiceVerified: false,
            accounting:
              "Provider-reported cost is recorded where available; guard charges the greater of reservation and reported cents per run, with no automatic refunds",
          }
        : {
            accounting:
              "Local preview/legacy nonlaunch budgeting; no hosted invoice verified",
          },
    };
  }
  refundUnstartedSourceBuilds(bot: Bot) {
    const current = this.get(bot.id, bot.owner);
    const migration = this.db
      .prepare("SELECT owner,hash FROM source_migrations WHERE bot=?")
      .get(bot.id) as { owner: string; hash: string } | undefined;
    // Builder persists its first user message BEFORE agent creation or inference.
    // Historical reservations are refundable only with this positive pre-run proof.
    if (
      current.workspace?.status !== "uncertain" ||
      current.workspace.agentId ||
      current.sourceRelease ||
      current.messages.length ||
      current.versions.length ||
      !migration ||
      migration.owner !== current.owner ||
      migration.hash !== digest(current.files)
    )
      return;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO model_reservation_refunds SELECT launch,bot,operation,'migration-blocked-before-builder',? FROM model_reservations WHERE bot=? AND owner=?",
      )
      .run(migration.hash, current.id, current.owner);
  }
  refundUnboundSourceBuilds(bot: Bot) {
    const current = this.get(bot.id, bot.owner);
    const w = current.workspace;
    if (
      w?.kind !== "camelrun" ||
      w.status !== "ready" ||
      w.agentId ||
      current.versions.length ||
      !current.sourceRelease
    )
      return;
    const migration = this.db
      .prepare("SELECT owner,hash FROM source_migrations WHERE bot=?")
      .get(current.id) as { owner: string; hash: string } | undefined;
    const exports = this.db
      .prepare("SELECT operation,json FROM source_exports WHERE bot=?")
      .all(current.id) as { operation: string; json: string }[];
    if (
      !migration ||
      migration.owner !== current.owner ||
      migration.hash !== digest(current.files) ||
      migration.hash !== current.sourceRelease.sourceHash ||
      exports.length !== 1 ||
      exports[0].operation !== "migration-v1"
    )
      return;
    const selection = JSON.parse(exports[0].json);
    if (
      selection.phase !== "export" ||
      !selection.snapshotId ||
      !selection.forkId ||
      selection.expectedManifestHash !== current.sourceRelease.manifestHash
    )
      return;
    // This source builder always persists agent binding before agent.run. Its
    // absence proves legacy reservations stopped before inference, even when
    // the user message was already saved. Retain the original replay keys.
    this.db
      .prepare(
        "INSERT OR IGNORE INTO model_reservation_refunds SELECT launch,bot,operation,'source-mount-preflight-before-agent-binding',? FROM model_reservations WHERE bot=? AND owner=?",
      )
      .run(migration.hash, current.id, current.owner);
  }
  admitAccount(owner: string) {
    if (this.db.prepare("SELECT owner FROM accounts WHERE owner=?").get(owner))
      return;
    const count = this.db.prepare("SELECT count(*) n FROM accounts").get() as {
      n: number;
    };
    if (count.n >= (this.quotas.policy ? 1000 : 100))
      throw Object.assign(Error("Public account capacity reached"), {
        statusCode: 429,
      });
    this.db.prepare("INSERT INTO accounts VALUES(?)").run(owner);
  }
  reservePublicOperation(owner: string, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Keep legacy rollup retention unchanged; the new audit retains totals.
      if (!this.quotas.policy)
        this.db.prepare("DELETE FROM public_usage WHERE day<?").run(day);
      const row = this.db
        .prepare("SELECT n FROM public_usage WHERE owner=? AND day=?")
        .get(owner, day) as { n: number } | undefined;
      const total = this.db
        .prepare("SELECT coalesce(sum(n),0) n FROM public_usage WHERE day=?")
        .get(day) as { n: number };
      const profile = this.quotas.effective(owner, now);
      if (
        (profile.operationsPerDay !== null &&
          (row?.n || 0) >= profile.operationsPerDay) ||
        (!this.quotas.policy && total.n >= 100)
      )
        throw Object.assign(Error("Daily public operation allowance reached"), {
          statusCode: 429,
        });
      this.db
        .prepare(
          "INSERT INTO public_usage VALUES(?,?,1) ON CONFLICT(owner,day) DO UPDATE SET n=n+1",
        )
        .run(owner, day);
      this.quotas.record(owner, "operations", now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  create(
    owner: string,
    name: string,
    limits = { maxProjectsPerAccount: 10, maxProjects: 1000 },
  ) {
    const profile = this.quotas.effective(owner);
    const accountLimit = this.quotas.policy
      ? profile.projects
      : limits.maxProjectsPerAccount;
    if (accountLimit !== null && this.list(owner).length >= accountLimit)
      throw new Error(`Maximum ${accountLimit} bots per account`);
    if (
      (this.db.prepare("SELECT count(*) n FROM bots").get() as { n: number })
        .n >= (this.quotas.policy ? 1000 : limits.maxProjects)
    )
      throw Object.assign(Error("Project capacity reached"), {
        statusCode: 429,
      });
    const bot: Bot = {
      id: randomUUID(),
      owner,
      name,
      files: starter(name),
      messages: [],
      versions: [],
      connector: { kind: "pending", secretReady: false },
      updatedAt: new Date().toISOString(),
    };
    this.save(bot);
    return bot;
  }
  save(bot: Bot) {
    bot.updatedAt = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO bots SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM bot_deletions WHERE bot=?) ON CONFLICT(id) DO UPDATE SET json=excluded.json WHERE bots.owner=excluded.owner AND NOT EXISTS(SELECT 1 FROM bot_deletions WHERE bot=excluded.id) RETURNING id",
      )
      .get(bot.id, bot.owner, JSON.stringify(bot), bot.id);
    this.assertActive(bot);
  }
  get(id: string, owner: string): Bot {
    const row = this.db
      .prepare(
        "SELECT json FROM bots WHERE id=? AND owner=? AND NOT EXISTS(SELECT 1 FROM bot_deletions WHERE bot=bots.id)",
      )
      .get(id, owner) as { json: string } | undefined;
    if (!row)
      throw Object.assign(new Error("Bot not found"), { statusCode: 404 });
    return JSON.parse(row.json);
  }
  list(owner: string): Bot[] {
    return (
      this.db
        .prepare(
          "SELECT json FROM bots WHERE owner=? AND NOT EXISTS(SELECT 1 FROM bot_deletions WHERE bot=bots.id) ORDER BY rowid DESC",
        )
        .all(owner) as { json: string }[]
    ).map((x) => JSON.parse(x.json));
  }
  assertActive(bot: Pick<Bot, "id" | "owner">) {
    this.get(bot.id, bot.owner);
  }
  archivedBot(id: string, owner: string): Bot {
    const row = this.db
      .prepare("SELECT json FROM bots WHERE id=? AND owner=?")
      .get(id, owner) as { json: string } | undefined;
    if (!row) throw Object.assign(Error("Bot not found"), { statusCode: 404 });
    return JSON.parse(row.json);
  }
  deletion(id: string, owner: string) {
    this.archivedBot(id, owner);
    const row = this.db
      .prepare("SELECT json FROM bot_deletions WHERE bot=? AND owner=?")
      .get(id, owner) as { json: string } | undefined;
    return row
      ? (JSON.parse(row.json) as {
          id: string;
          name: string;
          deletedAt: string;
          status: "runtime-pending" | "archived";
          dataRetention: string;
        })
      : undefined;
  }
  archive(id: string, owner: string) {
    const bot = this.archivedBot(id, owner),
      existing = this.deletion(id, owner);
    if (existing) return existing;
    const record = {
      id,
      name: bot.name,
      deletedAt: new Date().toISOString(),
      status: "runtime-pending" as const,
      dataRetention:
        "Bot data, private source versions and backups retained; no automatic purge. Recovery requires operator reconciliation.",
    };
    this.db
      .prepare("INSERT OR IGNORE INTO bot_deletions VALUES(?,?,?)")
      .run(id, owner, JSON.stringify(record));
    return this.deletion(id, owner)!;
  }
  finishDeletion(id: string, owner: string) {
    const record = this.deletion(id, owner);
    if (!record) throw Error("Deletion fence required");
    record.status = "archived";
    this.db
      .prepare("UPDATE bot_deletions SET json=? WHERE bot=? AND owner=?")
      .run(JSON.stringify(record), id, owner);
    return record;
  }
  deletions(owner?: string) {
    const rows = (
      owner === undefined
        ? this.db.prepare("SELECT owner,json FROM bot_deletions").all()
        : this.db
            .prepare("SELECT owner,json FROM bot_deletions WHERE owner=?")
            .all(owner)
    ) as { owner: string; json: string }[];
    return rows.map((row) => ({ ...JSON.parse(row.json), owner: row.owner }));
  }
  close() {
    this.db.close();
  }
}
