import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Broker } from "./broker.ts";
import {
  RelayPolicy,
  RelayEvent,
  ReplyLease,
  binding,
  hash,
  active,
} from "./relay-policy.ts";
type Record = {
  binding: string;
  phase:
    | "empty"
    | "event-intent"
    | "committed"
    | "claim-intent"
    | "sending"
    | "sent"
    | "uncertain";
  eventId?: string;
  eventHash?: string;
  replyId?: string;
};
export class GatewayRelay {
  readonly policy: RelayPolicy;
  private auth: Buffer;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;
  constructor(
    private broker: Broker,
    policy: unknown,
    key: string,
    private now = Date.now,
  ) {
    this.policy = RelayPolicy.parse(policy);
    const route = broker.allowances.find(
      (a) => a.owner === this.policy.owner && a.bot === this.policy.bot,
    );
    if (
      !route ||
      route.expiresAt === null ||
      route.guildId !== this.policy.guildId ||
      !route.channelIds.includes(this.policy.channelIds[0]) ||
      Date.parse(route.expiresAt) < Date.parse(this.policy.expiresAt)
    )
      throw Error("Gateway binding exceeds hosting allowance");
    const bound = binding(this.policy, key);
    this.auth = Buffer.from(hash(key), "hex");
    broker.db.exec(
      "CREATE TABLE IF NOT EXISTS gateway_relay_sessions(id TEXT PRIMARY KEY,json TEXT NOT NULL)",
    );
    const row = broker.db
      .prepare("SELECT json FROM gateway_relay_sessions WHERE id=?")
      .get(this.policy.sessionId) as { json: string } | undefined;
    if (row) {
      const record = JSON.parse(row.json) as Record;
      if (record.binding !== bound)
        throw Error("Gateway session binding conflict");
      if (["event-intent", "claim-intent", "sending"].includes(record.phase)) {
        record.phase = "uncertain";
        this.save(record);
        if (record.replyId)
          this.tail = broker.settleReply(
            this.policy.owner,
            this.policy.bot,
            record.replyId,
            "uncertain",
          );
      }
    } else {
      if (
        Number(
          (
            broker.db
              .prepare("SELECT count(*) n FROM gateway_relay_sessions")
              .get() as { n: number }
          ).n,
        ) >= 10
      )
        throw Error("Gateway session quota");
      this.save({ binding: bound, phase: "empty" });
    }
  }
  private record() {
    return JSON.parse(
      (
        this.broker.db
          .prepare("SELECT json FROM gateway_relay_sessions WHERE id=?")
          .get(this.policy.sessionId) as { json: string }
      ).json,
    ) as Record;
  }
  private save(record: Record) {
    this.broker.db
      .prepare(
        "INSERT INTO gateway_relay_sessions VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
      )
      .run(this.policy.sessionId, JSON.stringify(record));
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.tail.then(fn);
    this.tail = task.catch(() => {});
    return task;
  }
  authenticate(header: string | undefined) {
    if (
      this.closed ||
      !header ||
      !/^Bearer [a-f0-9]{64}$/.test(header) ||
      !timingSafeEqual(Buffer.from(hash(header.slice(7)), "hex"), this.auth)
    )
      throw Error("Gateway authentication denied");
    active(this.policy, this.now());
  }
  dispatch(value: unknown) {
    return this.serial(async () => {
      active(this.policy, this.now());
      const event = RelayEvent.parse(value),
        p = this.policy;
      if (
        this.closed ||
        event.guildId !== p.guildId ||
        event.channelId !== p.channelIds[0] ||
        event.text !== p.marker
      )
        throw Error("Gateway scope denied");
      this.broker.assertGatewayRelease(p.owner, p.bot, p.sourceHash);
      const r = this.record(),
        digest = hash(JSON.stringify(event));
      if (r.eventId) {
        if (
          r.eventId !== event.id ||
          r.eventHash !== digest ||
          !["committed", "sending", "sent"].includes(r.phase)
        )
          throw Error("Gateway event consumed or uncertain");
        return { accepted: true, duplicate: true };
      }
      r.eventId = event.id;
      r.eventHash = digest;
      r.phase = "event-intent";
      this.save(r);
      try {
        await this.broker.dispatch(p.owner, p.bot, p.guildId, event);
        active(p, this.now());
        r.phase = "committed";
        this.save(r);
        return { accepted: true, duplicate: false };
      } catch {
        r.phase = "uncertain";
        this.save(r);
        throw Error("Gateway event uncertain");
      }
    });
  }
  claim() {
    return this.serial(async () => {
      active(this.policy, this.now());
      const r = this.record(),
        p = this.policy;
      if (this.closed || r.phase !== "committed" || !r.eventId)
        throw Error("Gateway send allowance consumed");
      r.phase = "claim-intent";
      r.replyId = r.eventId + "-0";
      this.save(r);
      try {
        this.broker.assertGatewayRelease(p.owner, p.bot, p.sourceHash);
        const lease = ReplyLease.parse(
          await this.broker.claimReply(p.owner, p.bot, r.eventId),
        );
        active(p, this.now());
        if (lease.channelId !== p.channelIds[0] || lease.replyId !== r.replyId)
          throw Error("Gateway reply scope denied");
        r.phase = "sending";
        this.save(r);
        return lease;
      } catch {
        r.phase = "uncertain";
        this.save(r);
        await this.broker.settleReply(p.owner, p.bot, r.replyId, "uncertain");
        throw Error("Gateway delivery uncertain");
      }
    });
  }
  acknowledge(replyId: string, outcome: "sent" | "uncertain") {
    return this.serial(async () => {
      active(this.policy, this.now());
      const r = this.record(),
        p = this.policy;
      if (
        this.closed ||
        r.replyId !== replyId ||
        (r.phase !== "sending" && r.phase !== outcome)
      )
        throw Error("Gateway acknowledgement denied");
      try {
        await this.broker.settleReply(p.owner, p.bot, replyId, outcome);
        r.phase = outcome;
        this.save(r);
        return { acknowledged: true };
      } catch {
        r.phase = "uncertain";
        this.save(r);
        throw Error("Gateway acknowledgement uncertain");
      }
    });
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
  expire() {
    return this.serial(async () => {
      if (!this.closed && this.now() < Date.parse(this.policy.expiresAt))
        return;
      const r = this.record();
      if (
        ["event-intent", "committed", "claim-intent", "sending"].includes(
          r.phase,
        )
      ) {
        r.phase = "uncertain";
        this.save(r);
        if (r.replyId)
          await this.broker.settleReply(
            this.policy.owner,
            this.policy.bot,
            r.replyId,
            "uncertain",
          );
      }
    });
  }
  async close() {
    this.closed = true;
    await this.expire();
    this.auth.fill(0);
  }
}
export async function listenGatewayRelay(relay: GatewayRelay, port = 18787) {
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      if (
        req.method !== "POST" ||
        req.headers.origin !== undefined ||
        req.headers["content-type"] !== "application/json"
      )
        throw Error("Route denied");
      relay.authenticate(req.headers.authorization);
      let bytes = Buffer.alloc(0);
      for await (const part of req) {
        bytes = Buffer.concat([bytes, part]);
        if (bytes.length > 8192) throw Error("Body limit");
      }
      const body = JSON.parse(bytes.toString());
      let result;
      if (req.url === "/dispatch")
        result = await relay.dispatch(
          z.object({ event: RelayEvent }).strict().parse(body).event,
        );
      else if (req.url === "/claim") {
        z.object({}).strict().parse(body);
        result = await relay.claim();
      } else if (req.url === "/ack") {
        const ack = z
          .object({
            replyId: ReplyLease.shape.replyId,
            outcome: z.enum(["sent", "uncertain"]),
          })
          .strict()
          .parse(body);
        result = await relay.acknowledge(ack.replyId, ack.outcome);
      } else if (req.url === "/status") {
        z.object({}).strict().parse(body);
        result = relay.status();
      } else throw Error("Route denied");
      res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: "Gateway relay rejected" }));
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const expiry = setTimeout(
    () => {
      void relay.expire().catch(() => {});
    },
    Math.max(1, Date.parse(relay.policy.expiresAt) - Date.now()),
  );
  expiry.unref();
  server.once("close", () => clearTimeout(expiry));
  return server;
}
