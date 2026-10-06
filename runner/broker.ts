import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { BotState } from "./state.ts";
import { type Executor } from "./gvisor.ts";
import {
  digest,
  validateFiles,
  Event,
  type BotEvent,
  type Version,
  type Bot,
} from "../server/domain.ts";
export const Allowance = z
  .object({
    owner: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    bot: z.string().uuid(),
    guildId: z.string().regex(/^\d{17,20}$/),
    channelIds: z
      .array(z.string().regex(/^\d{17,20}$/))
      .min(1)
      .max(16),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type Allowance = z.infer<typeof Allowance>;
const scope = (owner: string, bot: string) =>
  createHash("sha256")
    .update(JSON.stringify([owner, bot]))
    .digest("hex");
type Release = { version: Version; deployment: NonNullable<Bot["deployment"]> };
export class Broker {
  readonly db: DatabaseSync;
  private states = new Map<string, BotState>();
  private queues = new Map<string, { tail: Promise<unknown>; count: number }>();
  private closed = false;
  private gateway = "disabled; no Discord delivery";
  setGatewayConnected(connected = true) {
    this.gateway = connected ? "Discord connected" : "Discord disconnected";
  }
  readonly allowances: Allowance[];
  constructor(
    private directory: string,
    private executor: Executor,
    allowances: unknown,
  ) {
    this.allowances = z.array(Allowance).max(10).parse(allowances);
    const routes = new Set<string>(),
      scopes = new Set<string>();
    for (const a of this.allowances) {
      const key = scope(a.owner, a.bot);
      if (scopes.has(key)) throw Error("Duplicate bot allowance");
      scopes.add(key);
      for (const c of a.channelIds) {
        const route = a.guildId + ":" + c;
        if (routes.has(route)) throw Error("Ambiguous Discord route");
        routes.add(route);
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.db = new DatabaseSync(join(directory, "registry.sqlite"));
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=4096; CREATE TABLE IF NOT EXISTS releases(scope TEXT PRIMARY KEY,json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS versions(scope TEXT, id TEXT, json TEXT NOT NULL, PRIMARY KEY(scope,id))",
    );
  }
  private allowance(owner: string, bot: string) {
    const a = this.allowances.find((a) => a.owner === owner && a.bot === bot);
    if (!a) throw Error("Bot hosting scope denied");
    return a;
  }
  private state(owner: string, bot: string) {
    this.allowance(owner, bot);
    const key = scope(owner, bot);
    let state = this.states.get(key);
    if (!state) {
      state = new BotState(join(this.directory, key + ".sqlite"));
      this.states.set(key, state);
    }
    return state;
  }
  private release(owner: string, bot: string): Release | undefined {
    this.allowance(owner, bot);
    const row = this.db
      .prepare("SELECT json FROM releases WHERE scope=?")
      .get(scope(owner, bot)) as { json: string } | undefined;
    return row ? JSON.parse(row.json) : undefined;
  }
  private save(owner: string, bot: string, record: Release) {
    this.db
      .prepare(
        "INSERT INTO releases VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET json=excluded.json",
      )
      .run(scope(owner, bot), JSON.stringify(record));
  }
  private enqueue<T>(
    owner: string,
    bot: string,
    action: () => Promise<T>,
  ): Promise<T> {
    this.allowance(owner, bot);
    if (this.closed) return Promise.reject(Error("Runner shutting down"));
    const key = scope(owner, bot),
      q = this.queues.get(key) || { tail: Promise.resolve(), count: 0 };
    if (q.count >= 32 || (!this.queues.has(key) && this.queues.size >= 4))
      return Promise.reject(Error("Runner queue capacity"));
    q.count++;
    this.queues.set(key, q);
    const result = q.tail.then(action);
    const completed = result.finally(() => {
      if (--q.count === 0) this.queues.delete(key);
    });
    q.tail = completed.catch(() => {});
    return completed;
  }
  deploy(owner: string, bot: string, version: Version) {
    return this.enqueue(owner, bot, async () => {
      const a = this.allowance(owner, bot);
      if (Date.parse(a.expiresAt) <= Date.now())
        throw Error("Hosting allowance expired");
      validateFiles(version.files);
      if (
        !z.string().uuid().safeParse(version.id).success ||
        version.hash !== digest(version.files) ||
        !version.tests?.passed ||
        version.tests.hash !== version.hash ||
        version.runnerImage !== this.executor.image
      )
        throw Error("Release verification failed");
      const key = scope(owner, bot);
      const old = this.db
        .prepare("SELECT json FROM versions WHERE scope=? AND id=?")
        .get(key, version.id) as { json: string } | undefined;
      if (
        !old &&
        Number(
          (
            this.db
              .prepare("SELECT count(*) n FROM versions WHERE scope=?")
              .get(key) as { n: number }
          ).n,
        ) >= 30
      )
        throw Error("Runner version quota reached");
      if (old && old.json !== JSON.stringify(version))
        throw Error("Immutable version conflict");
      this.db
        .prepare("INSERT OR IGNORE INTO versions VALUES(?,?,?)")
        .run(key, version.id, JSON.stringify(version));
      const deployment: NonNullable<Bot["deployment"]> = {
        version: version.id,
        machineId: "event-driven",
        volumeId: "private-sqlite",
        app: "linux-gvisor",
        mode: "live",
        state: "started",
      };
      this.save(owner, bot, { version: structuredClone(version), deployment });
      this.state(owner, bot).log("Release activated; event driven sandbox");
      return deployment;
    });
  }
  stop(owner: string, bot: string) {
    return this.enqueue(owner, bot, async () => {
      const r = this.release(owner, bot);
      if (!r) throw Error("No deployment yet");
      r.deployment.state = "stopped";
      this.save(owner, bot, r);
      this.state(owner, bot).log("Bot stopped; data retained");
      return r.deployment;
    });
  }
  status(owner: string, bot: string) {
    const r = this.release(owner, bot);
    if (!r) return null;
    if (Date.parse(this.allowance(owner, bot).expiresAt) <= Date.now()) {
      r.deployment.state = "expired";
      this.save(owner, bot, r);
    }
    return r.deployment;
  }
  logs(owner: string, bot: string) {
    return this.state(owner, bot)
      .db.prepare("SELECT at,text FROM logs ORDER BY rowid DESC LIMIT 100")
      .all()
      .reverse()
      .concat([{ at: new Date().toISOString(), text: this.gateway }]);
  }
  dispatch(owner: string, bot: string, guild: string, event: BotEvent) {
    return this.enqueue(owner, bot, async () => {
      Event.parse(event);
      const a = this.allowance(owner, bot);
      if (a.guildId !== guild || !a.channelIds.includes(event.channelId))
        throw Error("Discord route denied");
      if (this.status(owner, bot)?.state !== "started")
        throw Error("Bot is not active");
      const r = this.release(owner, bot)!;
      try {
        const result = await this.state(owner, bot).event(
          r.version.files["bot.js"],
          event,
          (source, ev, state) => this.executor.execute(source, ev, state),
        );
        this.state(owner, bot).log(
          result.duplicate ? "Duplicate event ignored" : "Event committed",
        );
        return result;
      } catch {
        this.state(owner, bot).log("Event rejected or sandbox failed");
        throw Error("Event rejected or sandbox failed");
      }
    });
  }
  // Trusted gateway only: the web socket has no dispatch or delivery endpoint.
  drain(
    owner: string,
    bot: string,
    send: (channel: string, text: string, nonce: string) => Promise<void>,
  ) {
    return this.enqueue(owner, bot, async () => {
      if (this.status(owner, bot)?.state !== "started") return;
      const state = this.state(owner, bot),
        a = this.allowance(owner, bot);
      state.db
        .prepare("UPDATE outbox SET status='uncertain' WHERE status='sending'")
        .run();
      const rows = state.db
        .prepare(
          "SELECT id,channel,text FROM outbox WHERE status='pending' LIMIT 2",
        )
        .all() as { id: string; channel: string; text: string }[];
      for (const row of rows) {
        if (this.status(owner, bot)?.state !== "started") return;
        if (!a.channelIds.includes(row.channel))
          throw Error("Outbox route denied");
        state.db
          .prepare("UPDATE outbox SET status='sending' WHERE id=?")
          .run(row.id);
        try {
          await send(row.channel, row.text, row.id.slice(-25));
          state.db
            .prepare("UPDATE outbox SET status='sent' WHERE id=?")
            .run(row.id);
        } catch {
          state.db
            .prepare("UPDATE outbox SET status='uncertain' WHERE id=?")
            .run(row.id);
          state.log("Reply failed or uncertain; no automatic resend");
        }
      }
    });
  }
  async close() {
    this.closed = true;
    await Promise.all([...this.queues.values()].map((q) => q.tail));
    for (const state of this.states.values()) state.close();
    this.db.close();
  }
}
