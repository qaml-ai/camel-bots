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
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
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
          "SELECT coalesce(sum(CASE WHEN substr(day,1,7)=? THEN cents ELSE 0 END),0) cents,coalesce(sum(day=?),0) daily,coalesce(sum(day=? AND owner=?),0) account FROM model_reservations AS r WHERE launch=? AND NOT EXISTS(SELECT 1 FROM model_reservation_refunds AS f WHERE f.launch=r.launch AND f.bot=r.bot AND f.operation=r.operation)",
        )
        .get(day.slice(0, 7), day, day, owner, launch) as {
        cents: number;
        daily: number;
        account: number;
      };
      if (
        counts.account >= a.inference.accountRunsPerDay ||
        counts.daily >= a.inference.globalRunsPerDay ||
        counts.cents + a.inference.perRunCents > a.inference.totalCents
      )
        throw Object.assign(
          Error(
            "Approved model build allowance reached; paid build not started",
          ),
          { statusCode: 429 },
        );
      this.db
        .prepare("INSERT INTO model_reservations VALUES(?,?,?,?,?,?)")
        .run(launch, owner, bot, operation, day, a.inference.perRunCents);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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
    if (count.n >= 100)
      throw Object.assign(Error("Public account capacity reached"), {
        statusCode: 429,
      });
    this.db.prepare("INSERT INTO accounts VALUES(?)").run(owner);
  }
  reservePublicOperation(owner: string, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM public_usage WHERE day<?").run(day);
      const row = this.db
        .prepare("SELECT n FROM public_usage WHERE owner=? AND day=?")
        .get(owner, day) as { n: number } | undefined;
      const total = this.db
        .prepare("SELECT coalesce(sum(n),0) n FROM public_usage WHERE day=?")
        .get(day) as { n: number };
      if ((row?.n || 0) >= 20 || total.n >= 100)
        throw Object.assign(Error("Daily public operation allowance reached"), {
          statusCode: 429,
        });
      this.db
        .prepare(
          "INSERT INTO public_usage VALUES(?,?,1) ON CONFLICT(owner,day) DO UPDATE SET n=n+1",
        )
        .run(owner, day);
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
    if (this.list(owner).length >= limits.maxProjectsPerAccount)
      throw new Error(
        `Maximum ${limits.maxProjectsPerAccount} bots per account`,
      );
    if (
      (this.db.prepare("SELECT count(*) n FROM bots").get() as { n: number })
        .n >= limits.maxProjects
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
