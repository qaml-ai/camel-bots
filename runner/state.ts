import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { type Artifact } from "../server/engine.ts";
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
    artifact: Artifact,
    event: BotEvent,
    executor: (artifact: Artifact, event: BotEvent) => Promise<unknown>,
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
    // A crash between tenant commit and broker commit is uncertain. Persist an
    // admission marker first and never automatically execute this event twice.
    this.db.exec("CREATE TABLE IF NOT EXISTS invocations(id TEXT PRIMARY KEY)");
    if (this.db.prepare("SELECT id FROM invocations WHERE id=?").get(event.id))
      throw Error("Uncertain invocation requires operator reconciliation");
    if (
      Number(
        (
          this.db.prepare("SELECT count(*) n FROM invocations").get() as {
            n: number;
          }
        ).n,
      ) >= 10000
    )
      throw Error(
        "Invocation quota reached; operator retention review required",
      );
    this.db.prepare("INSERT INTO invocations VALUES(?)").run(event.id);
    const proposal = Proposal.parse(await executor(artifact, event));
    this.db.exec("BEGIN IMMEDIATE");
    try {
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
