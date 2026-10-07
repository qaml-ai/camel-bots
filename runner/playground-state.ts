import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { compileFiles, type Artifact } from "../server/engine.ts";
import {
  Event,
  Proposal,
  validateFiles,
  type BotEvent,
} from "../server/domain.ts";
import { checkStorage, requireBoundedFilesystem } from "./storage.ts";

type Runner = (
  artifact: Artifact,
  event: BotEvent,
  directory: string,
  namespace: string,
) => Promise<unknown>;
type Head = { generation: number; revision: number };
const conflict = (text: string) =>
  Object.assign(Error(text), { statusCode: 409 });
// Metadata is trusted and never mounted into the Worker. Each generation contains
// only playground native SQLite; deployment directories/namespaces never enter here.
export class PlaygroundState {
  private queues = new Map<string, { tail: Promise<unknown>; count: number }>();
  private closed = false;
  private root: string;
  constructor(
    directory: string,
    private run: Runner,
    private bounded = false,
  ) {
    this.root = resolve(directory);
  }
  // Trusted adapters use this to cancel an active rehearsal when archiving.
  namespace(owner: string, bot: string) {
    z.string()
      .regex(/^[a-zA-Z0-9_-]{1,100}$/)
      .parse(owner);
    z.string().uuid().parse(bot);
    return createHash("sha256")
      .update(JSON.stringify(["playground-v1", owner, bot]))
      .digest("hex");
  }
  private sync(path: string) {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  private directory(path: string) {
    const created = !existsSync(path);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory())
      throw Error("Playground storage must be a real private directory");
    if (this.bounded) requireBoundedFilesystem(path);
    chmodSync(path, 0o700);
    if (created) {
      this.sync(path);
      this.sync(dirname(path));
    }
    return realpathSync(path);
  }
  private enqueue<T>(
    owner: string,
    bot: string,
    action: (db: DatabaseSync, path: string, key: string) => Promise<T>,
  ): Promise<T> {
    if (this.closed) return Promise.reject(Error("Playground shutting down"));
    const key = this.namespace(owner, bot);
    if (!this.queues.has(key) && this.queues.size >= 4)
      return Promise.reject(conflict("Playground capacity reached"));
    const queue = this.queues.get(key) ?? { tail: Promise.resolve(), count: 0 };
    if (queue.count >= 32)
      return Promise.reject(conflict("Playground queue capacity reached"));
    queue.count++;
    const result = queue.tail.then(async () => {
      this.root = this.directory(this.root);
      const path = this.directory(join(this.root, key));
      checkStorage(path);
      const metadata = join(path, "metadata.sqlite");
      if (existsSync(metadata) && !lstatSync(metadata).isFile())
        throw Error("Invalid playground metadata");
      const db = new DatabaseSync(metadata);
      try {
        db.exec(
          "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; PRAGMA max_page_count=128; CREATE TABLE IF NOT EXISTS head(id INTEGER PRIMARY KEY CHECK(id=1),generation INTEGER NOT NULL,revision INTEGER NOT NULL); INSERT OR IGNORE INTO head VALUES(1,0,0); CREATE TABLE IF NOT EXISTS resets(id TEXT PRIMARY KEY,previous INTEGER NOT NULL,generation INTEGER NOT NULL,restored INTEGER NOT NULL DEFAULT 0)",
        );
        chmodSync(metadata, 0o600);
        // Cross-instance/process admission. A crash rolls back metadata and keeps
        // every generation; recovery cannot race an active Worker invocation.
        db.exec("BEGIN IMMEDIATE");
        try {
          const value = await action(db, path, key);
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      } finally {
        db.close();
      }
    });
    const tail = result.catch(() => {});
    queue.tail = tail;
    this.queues.set(key, queue);
    void tail.then(() => {
      if (--queue.count === 0) this.queues.delete(key);
    });
    return result;
  }
  simulate(owner: string, bot: string, files: unknown, input: unknown) {
    const event = Event.parse(input),
      source = validateFiles(files);
    return this.enqueue(owner, bot, async (db, path, key) => {
      const artifact = await compileFiles(source);
      const head = db
        .prepare("SELECT generation,revision FROM head WHERE id=1")
        .get() as Head;
      const directory = this.directory(
        join(path, "generation-" + head.generation),
      );
      checkStorage(directory);
      // Persist an attempted-use marker even on execution failure, preventing an
      // undo from silently hiding state a failing handler might have committed.
      db.prepare("UPDATE head SET revision=revision+1 WHERE id=1").run();
      const marker = join(path, "generation-" + head.generation + ".used");
      if (!existsSync(marker)) {
        writeFileSync(marker, "attempted", { mode: 0o600, flag: "wx" });
        this.sync(marker);
        this.sync(path);
      }
      try {
        return Proposal.parse(await this.run(artifact, event, directory, key));
      } finally {
        checkStorage(directory);
      }
    });
  }
  reset(owner: string, bot: string, resetId: string, confirmed: boolean) {
    z.string().uuid().parse(resetId);
    if (confirmed !== true)
      return Promise.reject(
        Error("Confirm resetting this project's test data"),
      );
    return this.enqueue(owner, bot, async (db, path) => {
      const old = db
        .prepare("SELECT previous,generation,restored FROM resets WHERE id=?")
        .get(resetId) as
        { previous: number; generation: number; restored: number } | undefined;
      if (old) {
        if (old.restored)
          throw conflict(
            "This reset was already recovered; use a new operation ID",
          );
        return { reset: true, recoveryId: resetId, generation: old.generation };
      }
      const count = Number(
        (db.prepare("SELECT count(*) n FROM resets").get() as { n: number }).n,
      );
      if (count >= 3)
        throw conflict(
          "Three recovery copies retained; operator retention review required before another reset",
        );
      const head = db
        .prepare("SELECT generation,revision FROM head WHERE id=1")
        .get() as Head;
      const generation = count + 1;
      this.directory(join(path, "generation-" + generation));
      db.prepare(
        "INSERT INTO resets(id,previous,generation) VALUES(?,?,?)",
      ).run(resetId, head.generation, generation);
      db.prepare("UPDATE head SET generation=?,revision=0 WHERE id=1").run(
        generation,
      );
      return { reset: true, recoveryId: resetId, generation };
    });
  }
  // Trusted recovery adapter: do not restore after any new manual invocation.
  // Callers must establish ownership and explicit confirmation just as for reset.
  restore(owner: string, bot: string, recoveryId: string, confirmed: boolean) {
    z.string().uuid().parse(recoveryId);
    if (confirmed !== true)
      return Promise.reject(Error("Confirm playground recovery"));
    return this.enqueue(owner, bot, async (db, path) => {
      const reset = db
        .prepare("SELECT previous,generation,restored FROM resets WHERE id=?")
        .get(recoveryId) as
        { previous: number; generation: number; restored: number } | undefined;
      const head = db
        .prepare("SELECT generation,revision FROM head WHERE id=1")
        .get() as Head;
      if (
        !reset ||
        reset.restored ||
        reset.generation !== head.generation ||
        head.revision !== 0 ||
        existsSync(join(path, "generation-" + head.generation + ".used"))
      )
        throw conflict(
          "Recovery requires the current reset and no messages since reset; retained data needs operator review",
        );
      db.prepare("UPDATE head SET generation=?,revision=1 WHERE id=1").run(
        reset.previous,
      );
      db.prepare("UPDATE resets SET restored=1 WHERE id=?").run(recoveryId);
      return { restored: true };
    });
  }
  async close() {
    this.closed = true;
    await Promise.allSettled(
      [...this.queues.values()].map((queue) => queue.tail),
    );
  }
}
