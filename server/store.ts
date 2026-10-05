import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { starter, type Bot } from "./domain.ts";
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS bots(id TEXT PRIMARY KEY,owner TEXT NOT NULL,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,owner TEXT NOT NULL,csrf TEXT NOT NULL,expires INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS budgets(owner TEXT NOT NULL,day TEXT NOT NULL,builds INTEGER NOT NULL,PRIMARY KEY(owner,day)); CREATE TABLE IF NOT EXISTS operations(bot TEXT NOT NULL, id TEXT NOT NULL,result TEXT NOT NULL, PRIMARY KEY(bot,id));`,
    );
  }
  create(owner: string, name: string) {
    if (this.list(owner).length >= 10)
      throw new Error("Maximum 10 bots per account");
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
