import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { GatewayBroker } from "./gateway.ts";
import type { BotEvent } from "../server/domain.ts";
import {
  RelayPolicy,
  ReplyLease,
  binding,
  hash,
  allowance,
  active,
} from "./relay-policy.ts";
type LocalRecord = {
  binding: string;
  phase:
    | "empty"
    | "event-reserved"
    | "committed"
    | "claim-reserved"
    | "send-reserved"
    | "sent"
    | "uncertain";
  eventId?: string;
  eventHash?: string;
  replyId?: string;
};
export class RemoteGatewayBroker implements GatewayBroker {
  readonly policy: RelayPolicy;
  readonly allowances;
  private db: DatabaseSync;
  #key: string;
  private tail: Promise<unknown> = Promise.resolve();
  private connected = false;
  private closed = false;
  constructor(
    policy: unknown,
    key: string,
    private url: string,
    ledgerPath: string,
    private transport: typeof fetch = fetch,
    private now = Date.now,
    private timeoutMs = 12000,
  ) {
    this.policy = RelayPolicy.parse(policy);
    const bound = binding(this.policy, key),
      endpoint = new URL(url);
    if (
      endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== "/" ||
      endpoint.search ||
      endpoint.hash ||
      !endpoint.port
    )
      throw Error("Private SSM endpoint required");
    this.allowances = [allowance(this.policy)];
    this.#key = key;
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(ledgerPath);
    chmodSync(ledgerPath, 0o600);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA max_page_count=256; CREATE TABLE IF NOT EXISTS gateway_sessions(id TEXT PRIMARY KEY,json TEXT NOT NULL)",
    );
    const old = this.db
      .prepare("SELECT json FROM gateway_sessions WHERE id=?")
      .get(this.policy.sessionId) as { json: string } | undefined;
    if (old) {
      const r = JSON.parse(old.json) as LocalRecord;
      if (r.binding !== bound) {
        this.db.close();
        throw Error("Gateway session binding conflict");
      }
      if (
        ["event-reserved", "claim-reserved", "send-reserved"].includes(r.phase)
      ) {
        r.phase = "uncertain";
        this.save(r);
      }
    } else {
      if (
        Number(
          (
            this.db
              .prepare("SELECT count(*) n FROM gateway_sessions")
              .get() as { n: number }
          ).n,
        ) >= 10
      ) {
        this.db.close();
        throw Error("Gateway session quota");
      }
      this.save({ binding: bound, phase: "empty" });
    }
  }
  private record() {
    return JSON.parse(
      (
        this.db
          .prepare("SELECT json FROM gateway_sessions WHERE id=?")
          .get(this.policy.sessionId) as { json: string }
      ).json,
    ) as LocalRecord;
  }
  private save(r: LocalRecord) {
    this.db
      .prepare(
        "INSERT INTO gateway_sessions VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
      )
      .run(this.policy.sessionId, JSON.stringify(r));
  }
  private serial<T>(fn: () => Promise<T>) {
    const task = this.tail.then(fn);
    this.tail = task.catch(() => {});
    return task;
  }
  setGatewayConnected(connected = true) {
    this.connected = connected;
  }
  normalizeEvent(event: BotEvent, authorId: string, botUserId: string) {
    try {
      active(this.policy, this.now());
      const p = this.policy;
      if (
        this.closed ||
        !this.connected ||
        event.guildId !== p.guildId ||
        event.channelId !== p.channelIds[0] ||
        !event.mentioned ||
        (p.authorId && authorId !== p.authorId) ||
        !/^\d{17,20}$/.test(botUserId)
      )
        return;
      if (
        !new RegExp("^<@!?" + botUserId + ">\\s+" + p.marker + "$", "u").test(
          event.text,
        )
      )
        return;
      return { ...event, author: "Synthetic", text: p.marker };
    } catch {
      return;
    }
  }
  private scope(owner: string, bot: string) {
    if (this.closed || owner !== this.policy.owner || bot !== this.policy.bot)
      throw Error("Gateway scope denied");
    active(this.policy, this.now());
  }
  private async request(route: string, body: unknown) {
    try {
      active(this.policy, this.now());
      const response = await this.transport(new URL(route, this.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + this.#key,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(
          Math.max(
            1,
            Math.min(
              this.timeoutMs,
              Date.parse(this.policy.expiresAt) - this.now(),
            ),
          ),
        ),
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw Error("Response denied");
      }
      let bytes = Buffer.alloc(0);
      for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
        if (bytes.length + part.length > 8192) throw Error("Response limit");
        bytes = Buffer.concat([bytes, part]);
      }
      return JSON.parse(bytes.toString());
    } catch {
      throw Error("Gateway relay unavailable; no automatic replay");
    }
  }
  dispatch(owner: string, bot: string, guild: string, event: BotEvent) {
    return this.serial(async () => {
      this.scope(owner, bot);
      if (
        guild !== this.policy.guildId ||
        event.guildId !== guild ||
        event.channelId !== this.policy.channelIds[0] ||
        event.author !== "Synthetic" ||
        event.text !== this.policy.marker ||
        !event.mentioned ||
        !/^\d{17,20}$/.test(event.id)
      )
        throw Error("Gateway event denied");
      const r = this.record(),
        digest = hash(JSON.stringify(event));
      if (r.eventId) {
        if (
          r.eventId === event.id &&
          r.eventHash === digest &&
          ["committed", "sent"].includes(r.phase)
        )
          return { accepted: true, duplicate: true };
        throw Error("Gateway event consumed or uncertain");
      }
      r.eventId = event.id;
      r.eventHash = digest;
      r.phase = "event-reserved";
      this.save(r);
      try {
        const response = z
          .object({ accepted: z.literal(true), duplicate: z.boolean() })
          .strict()
          .parse(await this.request("/dispatch", { event }));
        active(this.policy, this.now());
        r.phase = "committed";
        this.save(r);
        return response;
      } catch {
        r.phase = "uncertain";
        this.save(r);
        throw Error("Gateway event uncertain; no automatic replay");
      }
    });
  }
  drain(
    owner: string,
    bot: string,
    send: (channel: string, text: string, nonce: string) => Promise<void>,
  ) {
    return this.serial(async () => {
      this.scope(owner, bot);
      const r = this.record();
      if (!this.connected || r.phase !== "committed" || !r.eventId) return;
      r.phase = "claim-reserved";
      this.save(r);
      let lease: ReplyLease | undefined;
      try {
        lease = ReplyLease.parse(await this.request("/claim", {}));
        if (
          lease.channelId !== this.policy.channelIds[0] ||
          lease.replyId !== r.eventId + "-0" ||
          lease.nonce !== lease.replyId
        )
          throw Error("Reply denied");
        r.phase = "send-reserved";
        r.replyId = lease.replyId;
        this.save(r);
        active(this.policy, this.now());
        if (!this.connected) throw Error("Gateway disconnected");
        await send(lease.channelId, lease.text, lease.nonce);
        z.object({ acknowledged: z.literal(true) })
          .strict()
          .parse(
            await this.request("/ack", {
              replyId: lease.replyId,
              outcome: "sent",
            }),
          );
        r.phase = "sent";
        this.save(r);
      } catch {
        r.phase = "uncertain";
        this.save(r);
        // A received lease can be settled once; never retry an unknown claim/send/ack.
        if (lease && this.now() < Date.parse(this.policy.expiresAt))
          await this.request("/ack", {
            replyId: lease.replyId,
            outcome: "uncertain",
          }).catch(() => {});
        throw Error("Gateway delivery uncertain; no automatic resend");
      }
    });
  }
  async remoteStatus() {
    return z
      .object({
        phase: z.string(),
        eventReserved: z.boolean(),
        sendReserved: z.boolean(),
        expiresAt: z.literal(this.policy.expiresAt),
      })
      .strict()
      .parse(await this.request("/status", {}));
  }
  status() {
    const r = this.record();
    return {
      phase: r.phase,
      eventReserved: !!r.eventId,
      sendReserved: !!r.replyId,
      expiresAt: this.policy.expiresAt,
    };
  }
  async close() {
    this.connected = false;
    await this.tail;
    this.closed = true;
    this.#key = "";
    this.db.close();
  }
}
