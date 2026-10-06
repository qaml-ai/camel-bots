import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { starter, type Bot } from "./domain.ts";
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
          "SELECT coalesce(sum(CASE WHEN substr(day,1,7)=? THEN cents ELSE 0 END),0) cents,coalesce(sum(day=?),0) daily,coalesce(sum(day=? AND owner=?),0) account FROM model_reservations WHERE launch=?",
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
        "INSERT INTO bots VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
      )
      .run(bot.id, bot.owner, JSON.stringify(bot));
  }
  get(id: string, owner: string): Bot {
    const row = this.db
      .prepare("SELECT json FROM bots WHERE id=? AND owner=?")
      .get(id, owner) as { json: string } | undefined;
    if (!row)
      throw Object.assign(new Error("Bot not found"), { statusCode: 404 });
    return JSON.parse(row.json);
  }
  list(owner: string): Bot[] {
    return (
      this.db
        .prepare("SELECT json FROM bots WHERE owner=? ORDER BY rowid DESC")
        .all(owner) as { json: string }[]
    ).map((x) => JSON.parse(x.json));
  }
  close() {
    this.db.close();
  }
}
