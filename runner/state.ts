import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execute } from "../server/sandbox.ts";
import { Event, Proposal, type BotEvent } from "../server/domain.ts";
export class BotState {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=2048;CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL);INSERT OR IGNORE INTO state VALUES(1,'{}');CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,hash TEXT NOT NULL);CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,channel TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending');CREATE TABLE IF NOT EXISTS logs(at TEXT,text TEXT);`,
    );
  }
  async event(
    source: string,
    event: BotEvent,
    executor: (
      source: string,
      event: BotEvent,
      state: Record<string, unknown>,
    ) => Promise<unknown> = execute,
  ) {
    Event.parse(event);
    const hash = createHash("sha256")
      .update(JSON.stringify(event))
      .digest("hex");
    const old = this.db
      .prepare("SELECT hash FROM receipts WHERE id=?")
      .get(event.id) as { hash: string } | undefined;
    if (old) {
      if (old.hash !== hash) throw new Error("Event ID conflict");
      return { duplicate: true, actions: [] };
    }
    if (
      Number(
        (this.db.prepare("SELECT count(*) n FROM receipts").get() as any).n,
      ) >= 10000
    )
      throw new Error(
        "Receipt quota reached; operator retention review required",
      );
    const state = JSON.parse(
      (
        this.db.prepare("SELECT json FROM state WHERE id=1").get() as {
          json: string;
        }
      ).json,
    );
    const proposal = Proposal.parse(await executor(source, event, state));
    if (Buffer.byteLength(JSON.stringify(proposal.state)) > 8000)
      throw Error("State exceeds 8 KB");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("UPDATE state SET json=? WHERE id=1")
        .run(JSON.stringify(proposal.state));
      this.db.prepare("INSERT INTO receipts VALUES(?,?)").run(event.id, hash);
      proposal.actions.forEach((a, i) =>
        this.db
          .prepare("INSERT INTO outbox(id,channel,text) VALUES(?,?,?)")
          .run(event.id + "-" + i, event.channelId, a.text),
      );
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { duplicate: false, actions: proposal.actions };
  }
  log(text: string) {
    this.db
      .prepare("INSERT INTO logs VALUES(?,?)")
      .run(
        new Date().toISOString(),
        text
          .replace(
            /(?:Bearer\s+\S+|art_[A-Za-z0-9]+|[A-Za-z\d_-]{24,}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,})/g,
            "[redacted]",
          )
          .slice(0, 200),
      );
    this.db.exec(
      "DELETE FROM logs WHERE rowid NOT IN (SELECT rowid FROM logs ORDER BY rowid DESC LIMIT 200)",
    );
  }
  close() {
    this.db.close();
  }
}
