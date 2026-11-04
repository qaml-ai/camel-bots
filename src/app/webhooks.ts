import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { transaction } from "../db.ts";
import { HostError } from "../discord/index.ts";
import { ApiError, errorResponse } from "../api/http.ts";
import { ClientLimit } from "../api/client-limit.ts";
import { clientIp } from "../api/oauth.ts";
import type { BotEvent, BotManifest, WebhookEvent } from "../types.ts";
import { limitHit } from "../ops/limit-hits.ts";

export const WEBHOOK_LIMITS = Object.freeze({ perBot: 10, perOwner: 100, bodyBytes: 256 * 1024,
  headerBytes: 16 * 1024, headers: 64, queryBytes: 8192, hookMinute: 30, botMinute: 60, ownerMinute: 120,
  botDaily: 2000, ownerDaily: 5000, pendingBot: 20, pendingOwner: 100, perClientMinute: 120 });
const NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const token = () => randomBytes(32).toString("base64url");
export function webhookName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME.test(name)) throw new ApiError(400, "invalid_webhook_name", "A webhook name is 1–64 lowercase letters, digits, - or _, starting with a letter");
}
const refused = (status: number, message: string) => new ApiError(status, "webhook_refused", message, undefined, status === 429 || status === 503 ? 60 : undefined);

/** Hop-by-hop, credentials meant for us, and what our proxies add (the sender's address among them). */
const DROPPED = /^(connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade|authorization|cookie|host|content-length|forwarded|via|x-real-ip|x-forwarded-.*|x-amzn-.*|cf-.*|cdn-loop)$/;

/** The body crosses once, as base64 bytes, never parsed or reserialized: the runtime gives code the bytes and their text. */
export async function webhookEvent(bot: string, name: string, request: Request): Promise<WebhookEvent> {
  const url = new URL(request.url);
  if (Buffer.byteLength(url.search) > WEBHOOK_LIMITS.queryBytes) throw refused(414, "Webhook query exceeds 8 KB");
  const excluded = new Set((request.headers.get("connection") ?? "").split(",").map(header => header.trim().toLowerCase()));
  const headers: Record<string, string> = Object.create(null);
  let bytes = 0, count = 0;
  for (const [key, value] of request.headers) {
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    if (++count > WEBHOOK_LIMITS.headers || bytes > WEBHOOK_LIMITS.headerBytes) throw refused(431, "Webhook headers exceed 64 fields or 16 KB");
    if (!DROPPED.test(key) && !excluded.has(key)) headers[key] = value;
  }
  if (Number(request.headers.get("content-length")) > WEBHOOK_LIMITS.bodyBytes) throw refused(413, "Webhook body exceeds 256 KB");
  const chunks: Uint8Array[] = []; let size = 0;
  const reader = request.body?.getReader();
  if (reader) try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > WEBHOOK_LIMITS.bodyBytes) { await reader.cancel(); throw refused(413, "Webhook body exceeds 256 KB"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = Buffer.concat(chunks);
  const query: Record<string, string[]> = Object.create(null);
  for (const [key, value] of url.searchParams) (query[key] ??= []).push(value);
  const now = Date.now();
  return { kind: "webhook", bot, name, method: request.method, headers, query, contentType: headers["content-type"] ?? null,
    rawBody: body.toString("base64"), receivedAt: now, at: now, guild: null, channel: null, user: null };
}

type Accept = (key: string, events: BotEvent[], client: pg.PoolClient) => Promise<() => void>;
export class Webhooks {
  readonly db: pg.Pool;
  readonly publicUrl: string;
  /** Per address, on this node, before a URL is looked up: guessing costs a sender its minute, not a query each. */
  readonly #clients = new ClientLimit(WEBHOOK_LIMITS.perClientMinute);
  constructor(db: pg.Pool, publicUrl: string) { this.db = db; this.publicUrl = publicUrl; }
  private shown(bot: string, row: { name: string; token: string }) {
    return { name: row.name, url: new URL(`/hooks/${encodeURIComponent(bot)}/${row.name}/${row.token}`, this.publicUrl).href };
  }
  async list(bot: string) {
    const { rows } = await this.db.query("select name, token from bot_webhooks where bot = $1 order by name", [bot]);
    return rows.map(row => this.shown(bot, row));
  }
  private async lock(sql: pg.PoolClient, bot: string): Promise<string> {
    const { rows } = await sql.query("select coalesce(t.billing_subject,b.owner) as id from app_bots b left join teams t on t.id=b.team_id where b.bot=$1", [bot]);
    if (!rows.length) throw refused(410, "Bot is no longer available");
    await sql.query("select pg_advisory_xact_lock(hashtext('webhooks:' || current_schema()),hashtext($1))", [rows[0].id]);
    return rows[0].id;
  }
  async create(bot: string, name: string) {
    webhookName(name);
    return transaction(this.db, async sql => {
      const owner = await this.lock(sql, bot);
      const existing = await sql.query("select name, token from bot_webhooks where bot = $1 and name = $2", [bot, name]);
      if (existing.rows.length) return this.shown(bot, existing.rows[0]);
      await this.room(sql, bot, owner);
      const { rows } = await sql.query("insert into bot_webhooks (bot,name,token,source) values ($1,$2,$3,'dynamic') returning name,token", [bot,name,token()]);
      return this.shown(bot, rows[0]);
    });
  }
  private async room(sql: pg.PoolClient, bot: string, owner: string) {
    const { rows: [row] } = await sql.query(`select count(*) filter (where h.bot = $1)::int as bot, count(*)::int as owner
      from bot_webhooks h join app_bots b using(bot) left join teams t on t.id=b.team_id where coalesce(t.billing_subject,b.owner) = $2`, [bot, owner]);
    if (row.bot >= WEBHOOK_LIMITS.perBot || row.owner >= WEBHOOK_LIMITS.perOwner) {
      limitHit("webhooks", bot, owner, row.bot >= WEBHOOK_LIMITS.perBot ? WEBHOOK_LIMITS.perBot : WEBHOOK_LIMITS.perOwner);
      throw refused(429, "Webhook limit: 10 per bot, 100 per owner");
    }
  }
  async rotate(bot: string, name: string) {
    webhookName(name);
    const { rows } = await this.db.query("update bot_webhooks set token = $3 where bot = $1 and name = $2 returning name,token", [bot,name,token()]);
    if (!rows.length) throw refused(404, "Webhook not found");
    return this.shown(bot, rows[0]);
  }
  async remove(bot: string, name: string) {
    webhookName(name);
    const { rowCount } = await this.db.query("delete from bot_webhooks where bot = $1 and name = $2 and source = 'dynamic'", [bot,name]);
    if (!rowCount && (await this.db.query("select 1 from bot_webhooks where bot=$1 and name=$2", [bot,name])).rowCount)
      throw refused(409, "Remove a manifest webhook from the manifest and publish");
  }
  /** Called inside the release transaction. Keep URLs on unchanged names and when adopting a dynamic hook. */
  async sync(bot: string, manifest: BotManifest, sql: pg.PoolClient | pg.Pool) {
    const names = (manifest.webhooks ?? []).map(h => h.name);
    if (!names.length) {
      await sql.query("delete from bot_webhooks where bot=$1 and source='manifest'", [bot]);
      return;
    }
    const owner = await this.lock(sql as pg.PoolClient, bot);
    if (names.length > WEBHOOK_LIMITS.perBot || new Set(names).size !== names.length) throw new HostError("At most 10 unique webhook names");
    names.forEach(webhookName);
    await sql.query("delete from bot_webhooks where bot=$1 and source='manifest' and not (name=any($2::text[]))", [bot,names]);
    for (const name of names) {
      const exists = await sql.query("select 1 from bot_webhooks where bot=$1 and name=$2", [bot,name]);
      if (!exists.rowCount) await this.room(sql as pg.PoolClient, bot, owner);
      await sql.query(`insert into bot_webhooks(bot,name,token,source) values ($1,$2,$3,'manifest')
        on conflict(bot,name) do update set source='manifest'`, [bot,name,token()]);
    }
  }
  async receive(request: Request, accept: Accept): Promise<Response> {
    try {
      const match = /^\/hooks\/([^/]+)\/([a-z][a-z0-9_-]{0,63})\/([\w-]{43})$/.exec(new URL(request.url).pathname);
      if (!match) throw refused(404, "Webhook not found");
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST", "cache-control": "no-store" } });
      if (!this.#clients.take(clientIp(request))) {
        limitHit("webhook_address", null, null);
        throw refused(429, "Too many webhook requests from this address");
      }
      const [, bot, name, supplied] = match;
      const { rows: [hook] } = await this.db.query(`select h.token, coalesce(t.billing_subject,b.owner) as owner, b.paused, r.version from bot_webhooks h
        join app_bots b using(bot) left join teams t on t.id=b.team_id left join bot_releases r using(bot) where h.bot=$1 and h.name=$2`, [bot,name]);
      if (!hook || !timingSafeEqual(Buffer.from(hook.token), Buffer.from(supplied!))) throw refused(404, "Webhook not found");
      if (!hook.version) throw refused(410, "Bot is not live");
      if (hook.paused) throw refused(503, "Bot is paused");
      const event = await webhookEvent(bot!, name!, request);
      const dispatch = await transaction(this.db, async sql => {
        await this.lock(sql, bot!);
        // Recheck after reading the body: rotation, pause or deletion invalidates requests still in flight.
        const { rows: [live] } = await sql.query(`select h.token,b.paused,r.version from bot_webhooks h join app_bots b using(bot)
          left join bot_releases r using(bot) where h.bot=$1 and h.name=$2`, [bot,name]);
        if (!live || live.token !== supplied) throw refused(404, "Webhook not found");
        if (!live.version) throw refused(410, "Bot is not live");
        if (live.paused) throw refused(503, "Bot is paused");
        // Keys are webhook:<bot>:<uuid>; the partial index holds only undelivered ones.
        const { rows: [pending] } = await sql.query(`select count(*) filter (where split_part(i.key, ':', 2) = $1)::int as bot, count(*)::int as owner
          from event_inbox i join app_bots b on b.bot = split_part(i.key, ':', 2) left join teams t on t.id=b.team_id
          where i.done_at is null and i.key like 'webhook:%' and coalesce(t.billing_subject,b.owner) = $2`, [bot, hook.owner]);
        if (pending.bot >= WEBHOOK_LIMITS.pendingBot || pending.owner >= WEBHOOK_LIMITS.pendingOwner) {
          limitHit("webhook_queue", bot!, hook.owner, pending.bot >= WEBHOOK_LIMITS.pendingBot ? WEBHOOK_LIMITS.pendingBot : WEBHOOK_LIMITS.pendingOwner);
          throw refused(429, "Webhook queue is full");
        }
        for (const [scope, minute, daily] of [[`owner:${hook.owner}`, WEBHOOK_LIMITS.ownerMinute, WEBHOOK_LIMITS.ownerDaily],
          [`bot:${bot}`, WEBHOOK_LIMITS.botMinute, WEBHOOK_LIMITS.botDaily], [`hook:${bot}:${name}`, WEBHOOK_LIMITS.hookMinute, WEBHOOK_LIMITS.botDaily]] as const) {
          const { rowCount } = await sql.query(`insert into webhook_budgets(scope,requests,daily) values($1,1,1)
            on conflict(scope) do update set minute=date_trunc('minute',now()), day=current_date,
            requests=case when webhook_budgets.minute=date_trunc('minute',now()) then webhook_budgets.requests+1 else 1 end,
            daily=case when webhook_budgets.day=current_date then webhook_budgets.daily+1 else 1 end
            where (webhook_budgets.minute<>date_trunc('minute',now()) or webhook_budgets.requests<$2)
              and (webhook_budgets.day<>current_date or webhook_budgets.daily<$3) returning 1`, [scope,minute,daily]);
          if (!rowCount) {
            limitHit("webhook_rate", bot!, hook.owner, minute);
            throw refused(429, "Webhook rate or daily limit reached");
          }
        }
        return accept(`webhook:${bot}:${randomUUID()}`, [event], sql);
      });
      dispatch();
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    } catch (error) {
      if (error instanceof ApiError) return errorResponse(error);
      // Errors can contain query parameters or headers; never log them at this public boundary.
      return new Response("Webhook temporarily unavailable", { status: 503, headers: { "retry-after": "60", "cache-control": "no-store" } });
    }
  }
}
