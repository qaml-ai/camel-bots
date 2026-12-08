import { AppDmStops, activeDmStops } from "../discord/dm-stops.ts";
import { dmPauseInput, dmResumeInput } from "./dm-commands.ts";
import { createRewardCode } from "./reward-codes.ts";
import { FREE_TIER } from "../shared/free-tier.ts";
import { publicLinksReport, type PublicLinks } from "../api/public-links.ts";
import { creatorsReport } from "./creators-report.ts";
import { creatorAction, lockCreditCodes, type Creators } from "../app/creators.ts";
import { activePaidTierSql, dailyAllowanceSql, hasPurchasesSchema, monthlyAllowanceSql } from "../app/creator-sql.ts";
import { OpsCreator } from "../api/schemas.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { botBucket, spentUsdOf, type EndUserCredits } from "../app/credits.ts";
import { MONTHLY_POOL_KEY, utcDay } from "../app/local-end-user-credits.ts";
import { TEST_SERVER_KINDS } from "../app/test-server-counts.ts";
import { DM_KINDS } from "../discord/dm-counts.ts";
import { ApiError } from "../api/http.ts";
import { readBotCode, type BotFiles } from "./bot-code.ts";
import { clip, opsEvent, scrub } from "./events.ts";
import { fetchHosts } from "./fetch-hosts.ts";
import { healAttempt, healAttempts, healCandidates } from "./heal.ts";
import type { OwnerNotices } from "./owner-notices.ts";
import type { TemplateUpdates } from "../templates/update.ts";
import { pageCounts } from "./template-updates-report.ts";
import { rewardsReport } from "./rewards-report.ts";
import { type RewardsSettings } from "../shared/rewards.ts";
import { referralsReport, type ReferralSettings } from "./referrals-report.ts";
import { manageScanAccount, scanAccountAction } from "./scan-account.ts";
import { createOpsAdminMcp, OPS_ADMIN_MCP_PATH } from "./admin-mcp.ts";
import { reconnectSharedShard, type GatewayReconnect } from "./gateway-reconnect.ts";
import type { ScanLoginConfig } from "../api/scan-login.ts";
import * as Q from "./queries.ts";
import { recentReports, sendTeamMessage } from "../api/team-messages.ts";
import type { Triage } from "./triage.ts";
import type { Bans } from "../app/bans.ts";
import { givenSteps, type MigrationRepair } from "../app/migration-repair.ts";
import type { AlarmRepair } from "../app/alarm-repair.ts";
import { validateSourcePatch, type SourceRepair } from "../app/source-repair.ts";
import { PICTURE_ID, type PagePictures } from "../api/page-pictures.ts";
import { IMAGE_ASSET_NAME, type BotImageAssets } from "../api/image-assets.ts";
import type { Builder } from "../api/builder.ts";
import type { WorkerdBotStore } from "../storage/workerd-store.ts";

/**
 * The operator API (docs/operations/observability.md): JSON under /ops/, for scripts/ops.ts. Reads (GET) carry
 * `Authorization: Bearer <OPS_TOKEN>`. That static token only reads: every change (POST) needs a team operator's own
 * ops sign-in instead, `Authorization: Bearer <ops OAuth access token>` checked by `operator` (the same OAuth grant
 * and OPS_MCP_USERS check as /ops/mcp), and is refused without one. The admin MCP path has a separate `OPS_ADMIN_TOKEN`.
 * Legacy responses contain metadata: never tokens, client secrets, sessions or people's messages, except the builder's messages with
 * `content=1`, and every such read is recorded (ops_events `ops_content_read`), and a bot's files with `code`, recorded
 * too (`ops_code_read`, src/ops/bot-code.ts). It reads only, except `POST
 * /ops/reply`, which stores a reply from the team for a user (src/api/team-messages.ts): no turn, no AI, nothing sent;
 * and `POST /ops/budget`, which sets a person's own free AI per month or day (users.ai_daily_usd); and `POST
 * /ops/definitions`, which deletes the camelRun definitions nothing uses (GET lists them); referral voids and
 * reward block/unblock, code disable and creator decisions are operator-only credit controls. Code creation also
 * has a separately allowlisted MCP tool, sharing the audited transaction (src/ops/reward-codes.ts). Public links can be
 * turned off with POST /ops/public-links/:bot/off, optionally removing and blocking their other servers. `POST /ops/ban`
 * and `POST /ops/unban` ban and unban an account or a bot (src/app/bans.ts, docs/operations/bans.md), recorded in `bans`
 * as "operator" via "ops-api"; GET /ops/bans lists what is banned now and the latest bans and unbans.
 * `POST /ops/repair/migrations` puts back the database steps a bot's live version dropped, as a new version
 * (src/app/migration-repair.ts), or with `steps` sets the exact lists an operator gives; with dryRun it changes nothing,
 * and with no bot lists the bots failing on their database steps in the last 24 hours.
 * POST /ops/dms/pause and /ops/dms/resume change DM stops and record the operator in ops_events.
 * GET /ops/pictures reads rows only; POST /ops/picture/remove deletes the object and records its removal on the row.
 * GET /ops/images lists a bot's saved images. POST /ops/image/remove records a team removal in bot_changes.
 * POST /ops/scan-account manages dedicated scan accounts. POST /ops/gateways/shared/reconnect {shardId, fresh?, reason}
 * asks a shared gateway shard to reconnect (fresh by default), audited as ops_gateway_reconnect with the operator.
 */
export interface OpsApiConfig {
  pictures?: PagePictures;
  imageAssets?: Pick<BotImageAssets, "remove">;
  publicLinks?: PublicLinks;
  db: Db;
  token?: string;
  /**
   * The team operator (Discord user id) an `Authorization` header signs in as: an ops-resource OAuth access token whose
   * account is on OPS_MCP_USERS, else null. Every write needs one; without `operator`, no write is served.
   */
  operator?: (authorization: string | null) => Promise<string | null>;
  adminToken?: string;
  readTokens?: readonly string[];
  scanLogin?: ScanLoginConfig;
  /** For `budget`: everyone's shared daily bots pool (src/shared/free-tier.ts), what a person has without their own. */
  aiDailyUsd?: number;
  /** For `builder`: camel-builder's history in camelRun. */
  camelRun?: CamelRun;
  node?: string;
  /** For `notices`: who would be told their app's bot is offline (a dry run: nothing is sent). */
  ownerNotices?: OwnerNotices;
  templateUpdates?: TemplateUpdates;
  /** For `triage`: what the alert-triage agent wrote, or would have (src/ops/triage.ts). */
  triage?: Triage;
  /** For `heal`: the team's Discord user ids (OPS_MCP_USERS), whose bots are never healed. */
  team?: string[];
  /**
   * camelRun's end-user credits (src/app/credits.ts): `budget` reads each bot's day and the person's ledger from
   * camelRun, which keeps them, and setting a person's own budget sets their allowance there too.
   */
  credits?: EndUserCredits;
  referralSettings?: ReferralSettings;
  rewardSettings?: RewardsSettings;
  creators?: Creators;
  referrals?: import("../app/referrals.ts").Referrals;
  /** For `code`: a bot's files as the owner's API reads them (src/ops/bot-code.ts). */
  code?: BotFiles;
  /** For `prompt_categories`: the category graph of what people ask for (src/ops/prompt-categories.ts). */
  categories?: (days: number) => Promise<unknown>;
  /** For `ban`, `unban` and `bans`: the team's bans (src/app/bans.ts). Without it they answer 503. */
  bans?: Bans;
  /** For `repair/migrations`: the team's repair of dropped database steps (src/app/migration-repair.ts). Without it, 503. */
  migrationRepair?: MigrationRepair;
  /** For `repair/sources`: audited partial-patch repair of a bot's live sources (src/app/source-repair.ts). Without it, 503. */
  sourceRepair?: SourceRepair;
  /** For `repair/alarms`: the team's put-back of dropped alarms (src/app/alarm-repair.ts). Without it, 503. */
  alarmRepair?: AlarmRepair;
  /** For `gateways/shared/reconnect`: a shared gateway shard's reconnect (src/ops/gateway-reconnect.ts). Without it, 503. */
  gatewayReconnect?: GatewayReconnect;
  /** For `storage`: workerd BotShardDO storage status, canary migration, and batch sweep. */
  storage?: WorkerdBotStore;
  /** For `builder-v1`: legacy v1 builder history audit and S3->v2 restore. */
  builder?: Builder;
}

/** The most a person's own daily bots pool may be: a guard against a typo ($200 for $20), not a policy. */
export const OWN_BUDGET_MAX_USD = 50;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const digest = (value: string) => createHash("sha256").update(value).digest();

/** Whether `header` is `Bearer <token>`: compared as hashes, in constant time whatever either's length. */
export function opsAuthorized(header: string | null, token: string): boolean {
  const given = /^Bearer (.+)$/.exec(header ?? "")?.[1] ?? "";
  return timingSafeEqual(digest(given), digest(token)) && given.length > 0;
}

/** `OpsApiConfig.operator` from the OAuth server: an ops-resource access token of an OPS_MCP_USERS account. */
export function oauthOperator(oauth: { authenticate(authorization: string | null, resource: "ops"): Promise<{ owner: string } | undefined>; opsUser(user: string): boolean }) {
  return async (authorization: string | null): Promise<string | null> => {
    const principal = await oauth.authenticate(authorization, "ops");
    return principal && oauth.opsUser(principal.owner) ? principal.owner : null;
  };
}

export function opsHandler(config: OpsApiConfig): (request: Request) => Promise<Response | null> {
  const { db, adminToken } = config;
  const admin = adminToken && adminToken === adminToken.trim() && adminToken !== config.token?.trim() && !config.readTokens?.includes(adminToken)
    ? createOpsAdminMcp(db, config.scanLogin, config.team ?? [], config.node) : null;
  const serve = async (request: Request, url: URL, signedIn: string | null): Promise<Response | null> => {
    if (url.pathname === "/ops/scan-account") {
      if (request.method !== "POST") {
        const response = json({ error: "POST /ops/scan-account" }, 405);
        response.headers.set("allow", "POST");
        return response;
      }
      const action = scanAccountAction(await request.json().catch(() => null));
      if (!action) return json({ error: "use action list, or action create or remove with a name" }, 400);
      try {
        const result = await manageScanAccount(db, action, config.node);
        return json(result, "error" in result ? 409 : 200);
      } catch {
        return json({ error: "scan account management failed" }, 500);
      }
    }
    const [, , command, ...rest] = url.pathname.split("/");
    if (command === "gateways" && rest.length === 2 && rest[0] === "shared" && rest[1] === "reconnect") {
      if (request.method !== "POST") return json({ error: "POST /ops/gateways/shared/reconnect" }, 405);
      if (!config.gatewayReconnect) return json({ error: "the shared gateway is not on this node" }, 503);
      if (!signedIn) return json({ error: "unauthorized" }, 401);
      const body = await request.json().catch(() => null) as { shardId?: unknown; fresh?: unknown; reason?: unknown } | null;
      if (!body || !Number.isInteger(body.shardId) || (body.shardId as number) < 0 || (body.shardId as number) > 1023
        || (body.fresh !== undefined && typeof body.fresh !== "boolean") || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000) {
        return json({ error: "shardId (an integer), optional fresh (default true) and a reason are required" }, 400);
      }
      const result = await reconnectSharedShard(db, config.gatewayReconnect,
        { shardId: body.shardId as number, fresh: body.fresh !== false, reason: body.reason, by: signedIn, via: "ops-api" }, config.node);
      return json({ shard: body.shardId, ...result.body }, result.status);
    }
    // Operator token only. These are not exposed through the dashboard or the read-only MCP tools.
    if (command === "pictures") {
      if (request.method !== "GET") return json({ error: "GET /ops/pictures?target=<bot|server|user>" }, 405);
      const target = url.searchParams.get("target")?.trim();
      if (!target) return json({ error: "Choose a bot, server or user" }, 400);
      const bots = await Q.findBots(db, target);
      const { rows } = await db.query(`select p.* from page_pictures p
        where p.bot_id = any($1::text[]) or p.bot_id = $2 or p.guild_id = $2 or p.uploader = $2
          or p.uploader in (select id from users where lower(name) = lower($2))
        order by p.created_at desc, p.id desc`, [bots, target]);
      return json({ pictures: rows });
    }
    if (command === "picture") {
      if (rest.length !== 1 || rest[0] !== "remove") return json({ error: "unknown picture command" }, 404);
      if (request.method !== "POST") return json({ error: "POST /ops/picture/remove" }, 405);
      if (!config.pictures) return json({ error: "pictures unavailable" }, 503);
      const body = await request.json().catch(() => null);
      if (!body || typeof body.id !== "string" || !PICTURE_ID.test(body.id)
        || body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000)
        || body.author !== undefined && (typeof body.author !== "string" || !body.author.trim() || body.author.length > 100)) {
        return json({ error: "A picture id, optional reason and operator name are required" }, 400);
      }
      try {
        await config.pictures.removeById(body.id, body.author?.trim() || "operator", body.reason || null);
        return json({ id: body.id, removed: true });
      } catch (error) { return json({ error: clip(error) }, error instanceof ApiError ? error.status : 500); }
    }
    if (command === "images" && !rest.length) {
      if (request.method !== "GET") return json({ error: "GET /ops/images?bot=<id or name>" }, 405);
      const target = url.searchParams.get("bot")?.trim();
      if (!target) return json({ error: "Choose a bot" }, 400);
      try {
        const bot = await oneBot(target);
        if (bot instanceof Response) return bot;
        const { rows } = await db.query(`select name, content_type, width, height, size_bytes, created_by, created_at, moderation_id, moderation_sexual
          from bot_image_assets where bot_id = $1 order by name`, [bot]);
        return json({ bot, images: rows });
      } catch (error) { return json({ error: clip(error) }, error instanceof ApiError ? error.status : 500); }
    }
    if (command === "image") {
      if (rest.length !== 1 || rest[0] !== "remove") return json({ error: "unknown image command" }, 404);
      if (request.method !== "POST") return json({ error: "POST /ops/image/remove" }, 405);
      if (!config.imageAssets) return json({ error: "saved images unavailable" }, 503);
      const body = await request.json().catch(() => null);
      if (!body || typeof body.bot !== "string" || !body.bot.trim() || typeof body.name !== "string" || !IMAGE_ASSET_NAME.test(body.name)
        || body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000)
        || body.author !== undefined && (typeof body.author !== "string" || !body.author.trim() || body.author.length > 100)) {
        return json({ error: "A bot, saved image name, optional reason and operator name are required" }, 400);
      }
      try {
        const bot = await oneBot(body.bot.trim());
        if (bot instanceof Response) return bot;
        await config.imageAssets.remove(bot, body.name, body.author?.trim() || "operator", { reason: body.reason || null, team: true });
        return json({ bot, name: body.name, removed: true });
      } catch (error) { return json({ error: clip(error) }, error instanceof ApiError ? error.status : 500); }
    }
    if (command === "public-links") {
      if (!config.publicLinks) return json({ error: "public_links_off" }, 404);
      try {
        const wanted = request.method === "GET" ? url.searchParams.get("bot") : decodeURIComponent(rest[0] ?? "");
        const ids = wanted ? await Q.findBots(db, wanted) : [];
        if (wanted && !ids.length) return json({ error: `no bot ${wanted}` }, 404);
        if (ids.length > 1) return json({ error: `${ids.length} bots are named ${wanted}: ask by id`, matches: ids }, 409);
        if (request.method === "GET") return json(await publicLinksReport(db, ids[0]));
        if (request.method !== "POST" || rest.length !== 2 || !["off", "unblock"].includes(rest[1]!)) return json({ error: "Use GET or POST /ops/public-links/:bot/off" }, 405);
        if (rest[1] === "unblock") return json(await config.publicLinks.unblock(ids[0]!, "team"));
        const input = await request.json().catch(() => null);
        if (!input || typeof input.remove !== "boolean" || typeof input.reason !== "string" || input.reason.length > 1000) return json({ error: "remove and reason are required" }, 400);
        return json(await config.publicLinks.turnOff(ids[0]!, "team", input.remove, true, input.reason));
      } catch (error) { return json({ error: error instanceof Error ? error.message : "Public links failed", ...(error instanceof ApiError ? { code: error.code } : {}) }, error instanceof ApiError ? error.status : 500); }
    }
    if (command === "creators" && request.method === "POST") {
      if (!config.creators) return json({ error: "creators unavailable" }, 503);
      const body = await request.json().catch(() => null);
      const parsed = OpsCreator.safeParse(body);
      if (!parsed.success || typeof body.user !== "string" || typeof body.author !== "string" || !body.author.trim())
        return json({ error: "user, author and a creator action are required" }, 400);
      const person = await onePerson(body.user);
      if (person instanceof Response) return person;
      try { return json(await creatorAction(config.creators, person.id, parsed.data, body.author.slice(0, 100))); }
      catch (error) { return json({ error: clip(error), ...(error instanceof ApiError ? { code: error.code } : {}) }, error instanceof ApiError ? error.status : 500); }
    }
    if (command === "dms" && rest.length) {
      const [action] = rest;
      if (rest.length !== 1 || (action !== "pause" && action !== "resume")) return json({ error: "unknown DMs command" }, 404);
      if (request.method !== "POST") return json({ error: `POST /ops/dms/${action}` }, 405);
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "a JSON object is required" }, 400);
      const { author, ...args } = body;
      if (author !== undefined && (typeof author !== "string" || !author.trim() || author.length > 100)) return json({ error: "invalid author" }, 400);
      const operator = { by: author ? scrub(author.trim(), 100) : "operator", via: "ops-api" as const, node: config.node };
      const parsed = (action === "pause" ? dmPauseInput : dmResumeInput).safeParse(args);
      if (!parsed.success) return json({ error: parsed.error.issues[0]?.message }, 400);
      const stops = new AppDmStops(db, parsed.data.app);
      try {
        return json("reason" in parsed.data ? await stops.pause(parsed.data.reason, operator) : await stops.resume(parsed.data.note, operator));
      } catch (error) { return json({ error: scrub(error) }, 500); }
    }
    if (command === "reply") return request.method === "POST" ? await reply(request) : json({ error: "POST /ops/reply" }, 405);
    if (command === "referral" && rest[0] === "void" && request.method === "POST") {
      if (!config.referrals) return json({ error: "referrals unavailable" }, 503);
      const body = await request.json().catch(() => null) as { friend?: unknown; reason?: unknown } | null;
      if (!body || typeof body.friend !== "string" || !body.friend || typeof body.reason !== "string") return json({ error: "friend and reason required" }, 400);
      try { await config.referrals.void(body.friend, body.reason.slice(0, 1000)); return json({ friend: body.friend, state: "void" }); }
      catch { return json({ error: "referral void failed; retry to finish any pending refunds" }, 500); }
    }
    if (command === "reward" && rest[0] === "code") {
      if (rest[1] === "list" && request.method === "GET") {
        const rows = await db.query(`select c.*, (select count(*)::int from credit_rewards r where r.kind='code' and r.subject=c.code) as uses
          from reward_codes c order by c.created_at desc, c.code`);
        return json({ codes: rows.rows });
      }
      if ((rest[1] === "new" || rest[1] === "disable") && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body.code !== "string" || !body.code.trim()) return json({ error: "code required" }, 400);
        const code = body.code.trim().toUpperCase();
        if (rest[1] === "new") {
          try { return json(await createRewardCode(db, body, { by: "operator", via: "operator", node: config.node })); }
          catch (error) {
            if (error instanceof ApiError) return json({ error: error.message }, error.status);
            throw error;
          }
        }
        return transaction(db, async sql => {
          await lockCreditCodes(sql);
          const result = await sql.query("update reward_codes set disabled_at=coalesce(disabled_at,now()) where code=$1 returning *", [code]);
          if (!result.rowCount) return json({ error: "code not found" }, 404);
          await sql.query("insert into ops_events(kind,subject,detail,node) values('reward_code_disabled',$1,$2,$3)", [code, {}, config.node ?? null]);
          return json(result.rows[0]);
        });
      }
      return json({ error: "GET reward/code/list, POST reward/code/new or reward/code/disable" }, 405);
    }
    if (command === "reward" && (rest[0] === "block" || rest[0] === "unblock") && request.method === "POST") {
      const body = await request.json().catch(() => null) as { user?: unknown; reason?: unknown } | null;
      if (!body || typeof body.user !== "string" || !body.user || (body.reason !== undefined && typeof body.reason !== "string")) return json({ error: "user and optional reason required" }, 400);
      const person = await onePerson(body.user);
      if (person instanceof Response) return person;
      const blocked = rest[0] === "block";
      const changed = await db.query("update users set rewards_blocked_at = case when $2 then now() else null end where id = $1 returning rewards_blocked_at", [person.id, blocked]);
      if (!changed.rowCount) return json({ error: "user deleted" }, 404);
      await opsEvent(db, blocked ? "reward_blocked" : "reward_unblocked", person.id, { reason: (body.reason as string | undefined)?.slice(0, 1000) ?? "" }, config.node ?? null);
      return json({ user: person.id, rewards_blocked_at: changed.rows[0].rewards_blocked_at });
    }
    if (command === "ban" || command === "unban" || command === "bans") return await bans(command, request, url.searchParams);
    if (command === "repair") return await repair(rest, request);
    if (command === "budget" && request.method === "POST") return await setBudget(request);
    if (command === "storage") {
      if (!config.storage) return json({ error: "workerd storage is not enabled on this node" }, 503);
      if (rest.length === 1 && rest[0] === "status" && request.method === "GET") {
        try { return json(await config.storage.status()); }
        catch (error) { return json({ error: clip(error) }, 500); }
      }
      return json({ error: "Use GET /ops/storage/status" }, 405);
    }
    if (command === "builder-v1") {
      if (rest.length === 1 && rest[0] === "audit" && request.method === "GET") {
        const onlyLegacy = url.searchParams.get("onlyLegacy") !== "0";
        const { rows } = await db.query<{
          owner: string;
          name: string | null;
          agent: string;
          runtime: string;
          v2_agent: string | null;
          setup: string | null;
          total_messages: number;
          last_day: string | null;
          updated_at: Date | null;
        }>(`
          select b.owner, u.name, b.agent, b.runtime, b.v2_agent, b.setup,
            coalesce(d.total_messages, 0)::int as total_messages,
            to_char(d.last_day, 'YYYY-MM-DD') as last_day,
            b.updated_at
          from builder_agents b
          left join users u on u.id = b.owner
          left join (
            select owner, sum(messages) as total_messages, max(day) as last_day
            from builder_daily group by owner
          ) d on d.owner = b.owner
          ${onlyLegacy ? "where b.agent like 'client_%'" : ""}
          order by d.last_day desc nulls last, coalesce(d.total_messages, 0) desc, b.owner asc
        `);
        return json({
          count: rows.length,
          rows: rows.map(r => ({
            owner: r.owner,
            name: r.name,
            agent: r.agent,
            runtime: r.runtime,
            v2Agent: r.v2_agent,
            setup: r.setup,
            totalMessages: r.total_messages,
            lastDay: r.last_day,
            updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
          })),
        });
      }
      if (rest.length === 1 && rest[0] === "restore" && request.method === "POST") {
        if (!config.builder) return json({ error: "builder is not enabled on this node" }, 503);
        const body = await request.json().catch(() => null) as {
          mode?: unknown;
          owner?: unknown;
          owners?: unknown;
          suffix?: unknown;
          force?: unknown;
          targetAgentId?: unknown;
          setup?: unknown;
          messages?: unknown;
          append?: unknown;
          compaction?: unknown;
          appendFromAgentId?: unknown;
          agentId?: unknown;
        } | null;
        if (!body || typeof body !== "object") return json({ error: "JSON body required" }, 400);
        try {
          if (body.mode === "check") {
            if (!Array.isArray(body.owners) || body.owners.length > 50 || body.owners.some(o => typeof o !== "string")) {
              return json({ error: "owners must be an array of up to 50 strings" }, 400);
            }
            return json({ results: await config.builder.checkV1HistoryStatus(body.owners) });
          }
          if (body.mode === "init") {
            if (typeof body.owner !== "string" || !body.owner.trim()) return json({ error: "owner is required" }, 400);
            return json(await config.builder.initV1HistoryRestore(body.owner.trim(), {
              ...(typeof body.suffix === "string" ? { suffix: body.suffix } : {}),
              ...(body.force === true ? { force: true } : {}),
            }));
          }
          if (body.mode === "chunk") {
            if (typeof body.targetAgentId !== "string" || !body.targetAgentId.trim()) return json({ error: "targetAgentId is required" }, 400);
            if (body.messages !== undefined && !Array.isArray(body.messages)) return json({ error: "messages must be an array" }, 400);
            return json(await config.builder.importV1HistoryChunk(body.targetAgentId.trim(), {
              messages: body.messages as unknown[] | undefined,
              append: Boolean(body.append),
              compaction: body.compaction ?? null,
              appendFromAgentId: typeof body.appendFromAgentId === "string" ? body.appendFromAgentId : null,
            }));
          }
          if (body.mode === "commit") {
            if (typeof body.owner !== "string" || !body.owner.trim()) return json({ error: "owner is required" }, 400);
            if (typeof body.targetAgentId !== "string" || !body.targetAgentId.trim()) return json({ error: "targetAgentId is required" }, 400);
            if (typeof body.setup !== "string" || !body.setup.trim()) return json({ error: "setup is required" }, 400);
            return json(await config.builder.commitV1HistoryRestore(body.owner.trim(), body.targetAgentId.trim(), body.setup.trim(), {
              appendFromAgentId: typeof body.appendFromAgentId === "string" ? body.appendFromAgentId : null,
            }));
          }
          if (body.mode === "retire") {
            if (typeof body.agentId !== "string" || !body.agentId.trim()) return json({ error: "agentId is required" }, 400);
            return json(await config.builder.retireOrphanedV2Agent(body.agentId.trim()));
          }
          return json({ error: "mode must be check, init, chunk, commit, or retire" }, 400);
        } catch (error) {
          return json({ error: clip(error) }, error instanceof ApiError ? error.status : 500);
        }
      }
      return json({ error: "Use GET /ops/builder-v1/audit or POST /ops/builder-v1/restore" }, 405);
    }
    if (request.method !== "GET") return json({ error: "read-only: GET only, but for POST /ops/reply, /ops/budget, /ops/referral/void, /ops/reward/block, /ops/reward/unblock, /ops/reward/code/new, /ops/reward/code/disable, /ops/creators, /ops/ban, /ops/unban, /ops/repair/migrations, /ops/repair/sources, /ops/repair/alarms, /ops/dms/pause, /ops/dms/resume and /ops/scan-account" }, 405);
    const arg = rest.length ? decodeURIComponent(rest.join("/")) : "";
    const query = url.searchParams;
    try {
      switch (command) {
        case "announcements": return json({ rows: await Q.announcements(db, config.team ?? [], query.get("team") === "true") });
        case "creators": return json(await creatorsReport(db, config.team ?? []));
        case "rewards": {
          const days = Number(query.get("days") ?? 30);
          if (!Number.isInteger(days) || days < 1 || days > 90) return json({ error: "days must be an integer from 1 to 90" }, 400);
          const user = query.get("user");
          const person = user ? await onePerson(user) : undefined;
          if (person instanceof Response) return person;
          return json(await rewardsReport(db, config.team ?? [], days, config.rewardSettings, person?.id));
        }
        case "referrals": {
          const days = Number(query.get("days") ?? 30);
          if (!Number.isInteger(days) || days < 1 || days > 90) return json({ error: "days must be an integer from 1 to 90" }, 400);
          const user = query.get("user");
          const person = user ? await onePerson(user) : undefined;
          if (person instanceof Response) return person;
          return json(await referralsReport(db, config.team ?? [], days, config.referralSettings, person?.id));
        }
        case "users": return json({ users: await Q.users(db, Math.min(Number(query.get("limit")) || 100, 500)) });
        case "bots": {
          if (!arg) return json({ error: "which bot: /ops/bots/<id or name>" }, 400);
          const bot = await oneBot(arg);
          return bot instanceof Response ? bot : json({ bot: await Q.bot(db, bot) });
        }
        // Who changed what on a bot (src/api/bot-changes.ts): /ops/changes/<bot id or name>, or ?by=<user> across bots;
        // limit (50, 500 at most), before (a change's id, to page).
        case "changes": {
          const limit = Number(query.get("limit") ?? 50);
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json({ error: "limit must be an integer from 1 to 500" }, 400);
          const before = query.has("before") ? Number(query.get("before")) : undefined;
          if (before !== undefined && !Number.isSafeInteger(before)) return json({ error: "before: a change's id" }, 400);
          const found = await Q.changes(db, { bot: arg || undefined, by: query.get("by") || undefined, limit, before });
          return "error" in found ? json({ error: found.error, ...(found.matches ? { matches: found.matches } : {}) }, found.status) : json(found);
        }
        case "errors": {
          const hours = query.get("hours");
          if (query.has("since") || hours === null) return json(await Q.errors(db, Q.sinceSeconds(query.get("since"), "1h")));
          const count = Number(hours);
          if (!/^\d+$/.test(hours) || count < 1 || count > 720) return json({ error: "hours must be an integer from 1 to 720" }, 400);
          return json(await Q.errors(db, count * 3600));
        }
        case "fetch_hosts": {
          const days = Number(query.get("days") ?? 7);
          if (!Number.isInteger(days) || days < 1 || days > 30) return json({ error: "days must be an integer from 1 to 30" }, 400);
          return json({ rows: await fetchHosts(db, config.team ?? [], days) });
        }
        case "apps": return json({ apps: await Q.apps(db) });
        // Whether the base templates are used and earn their keep (docs/operations/templates.md): counts only.
        case "templates": return json(await Q.templates(db));
        case "signups": return json(await Q.signups(db, Q.sinceSeconds(query.get("since"), "24h")));
        case "prompt_samples": {
          // What people asked for, in their words: the one read here that keeps content (approved 2026-11-01). A reason
          // is required, and the read is recorded, as `builder --content` is.
          const limit = Number(query.get("limit") ?? 10);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json({ error: "limit must be an integer from 1 to 100" }, 400);
          const reason = (query.get("reason") ?? "").trim().slice(0, 200);
          if (!reason) return json({ error: "a reason is required: the read is recorded (reason)" }, 400);
          // Only the ideas the job can still read: older ones are out of its 7 days (src/api/ideas.ts).
          const { rows } = await db.query(`
            select i.prompt, to_char(i.created_at at time zone 'utc', 'YYYY-MM-DD') as day, c.slug, c.confidence, c.fits
            from bot_ideas i left join prompt_categorized c on c.ref = 'idea:' || i.id
            where i.created_at > now() - interval '7 days'
            order by i.created_at desc limit $1`, [limit]);
          await opsEvent(db, "ops_content_read", null, { kind: "prompt_samples", count: rows.length, reason }, config.node ?? null);
          return json({ ideas: rows });
        }
        case "prompt_categories": {
          const days = Number(query.get("days") ?? 30);
          if (!config.categories) return json({ error: "the category graph is off on this node" }, 404);
          if (!Number.isInteger(days) || days < 1 || days > 365) return json({ error: "days must be an integer from 1 to 365" }, 400);
          return json(await config.categories(days));
        }
        case "inbox": return json(await Q.inbox(db));
        case "health": return json(await Q.health(db));
        case "voice": return json(await Q.voice(db, Q.sinceSeconds(query.get("since"), "24h")));
        case "test-servers": {
          const days = Math.min(Math.max(Math.trunc(Number(query.get("days"))) || 30, 1), 365);
          const team = query.get("team") === "true";
          return json({ days, team, kinds: TEST_SERVER_KINDS, ...await Q.testServers(db, config.team ?? [], days, team) });
        }
        case "dms": {
          // UTC days, today's included: 30 by default (as the connector's), up to a year.
          const days = Math.min(Math.max(Math.trunc(Number(query.get("days"))) || 30, 1), 365);
          return json({ stops: await activeDmStops(db), days, kinds: DM_KINDS, ...await Q.dms(db, days) });
        }
        case "findings": return json({ findings: await Q.findings(db, Math.min(Number(query.get("days")) || 7, 30), undefined, query.get("include_waiting") === "true") });
        case "builder": return await builder(arg, query);
        case "budget": return await budget(arg);
        case "code": return await code(arg, query);
        case "reports": return json({ reports: await recentReports(db, Q.sinceSeconds(query.get("since"), "7d")) });
        case "triage": return config.triage ? json(await config.triage.written(Q.sinceSeconds(query.get("since"), "24h"))) : json({ error: "the triage tool server is off on this node" }, 404);
        case "heal": {
          if (rest[0] === "attempts" && rest[1]) {
            const attempt = await healAttempt(db, rest[1]);
            return attempt ? json({ attempt }) : json({ error: `no attempt ${rest[1]}` }, 404);
          }
          if (rest[0] === "attempts") return json(await healAttempts(db, Q.sinceSeconds(query.get("since"), "7d")));
          return json(await healCandidates(db, Q.sinceSeconds(query.get("since"), "3d"), config.team ?? []));
        }
        case "notices": return config.ownerNotices ? json(await config.ownerNotices.plan()) : json({ error: "own apps are off on this node" }, 404);
        case "template-updates": {
          if (!config.templateUpdates) return json({ error: "template updates are off on this node" }, 404);
          const limit = Number(query.get("limit") ?? 50);
          if (!Number.isInteger(limit) || limit < 1) return json({ error: "limit must be a positive integer" }, 400);
          const { bots, next } = await config.templateUpdates.dryRun({ assumeEnabled: true, limit: Math.min(limit, 200),
            ...(query.has("bot") ? { bot: query.get("bot")! } : {}), ...(query.has("after") ? { after: query.get("after")! } : {}) });
          const totals = { byWouldDo: { apply: 0, notice: 0, nothing: 0 }, byReason: {} as Record<string, number>, byPages: {} as Record<string, number> };
          for (const bot of bots) {
            totals.byWouldDo[bot.wouldDo]++;
            totals.byReason[bot.reasonCode] = (totals.byReason[bot.reasonCode] ?? 0) + 1;
            for (const key of pageCounts(bot.pages)) totals.byPages[key] = (totals.byPages[key] ?? 0) + 1;
          }
          return json({ enabled: config.templateUpdates.enabled, templatesVersion: config.templateUpdates.templatesVersion, bots, totals, next });
        }
        default: return json({ error: "unknown command", commands: ["rewards", "POST reward/block", "POST reward/unblock", "referrals", "users", "bots/<bot>", "errors", "fetch_hosts", "apps", "signups", "prompt_categories", "prompt_samples", "builder/<user>", "budget/<user>", "code/<bot>", "inbox", "health", "voice", "dms", "test-servers", "findings", "notices", "template-updates", "heal", "heal/attempts", "heal/attempts/<id>", "reports", "triage", "bans", "POST reply", "POST budget", "POST ban", "POST unban", "POST repair/migrations", "POST repair/sources", "POST repair/alarms", "POST dms/pause", "POST dms/resume"] }, 404);
      }
    } catch (error) {
      if ((error as Error).message.startsWith("since ")) return json({ error: (error as Error).message }, 400);
      console.error(JSON.stringify({ type: "ops_api_failed", command, error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  };
  return async request => {
    const url = new URL(request.url);
    if (url.pathname === OPS_ADMIN_MCP_PATH) {
      if (!admin || !adminToken) return json({ error: "not found" }, 404);
      if (!opsAuthorized(request.headers.get("authorization"), adminToken)) {
        const response = json({ error: "unauthorized" }, 401);
        response.headers.set("www-authenticate", "Bearer");
        return response;
      }
      return admin(request);
    }
    // Not /ops itself: that's the team's dashboard page, the web app's (signed in with Discord, GET /api/ops/:tool).
    if (!url.pathname.startsWith("/ops/")) return null;
    const authorization = request.headers.get("authorization");
    let operator: string | null = null;
    if (request.method === "GET" || request.method === "HEAD") {
      if (!config.token) return null;
      if (!opsAuthorized(authorization, config.token)) return json({ error: "unauthorized" }, 401);
    } else {
      // The static operator token never changes anything: a write needs a team operator's own OAuth sign-in.
      if (!config.token && !config.operator) return null;
      operator = config.operator ? await config.operator(authorization) : null;
      if (!operator) {
        const response = json({ error: "unauthorized", error_description: "Changes need a camelBots team operator's ops sign-in (OAuth, scope ops); the operator token only reads" }, 401);
        response.headers.set("www-authenticate", 'Bearer scope="ops"');
        return response;
      }
    }
    if (!operator) return serve(request, url, null);
    // Every write is recorded first (no audit, no write) with the operator its OAuth sign-in names, whatever `author`
    // the body claims, then its status is added to that row.
    const { rows: [audit] } = await db.query("insert into ops_events(kind,subject,detail,node) values('ops_api_write',$1,$2,$3) returning id",
      [operator, { by: operator, via: "ops-api", method: request.method, path: url.pathname.slice(0, 200) }, config.node ?? null]);
    const response = await serve(request, url, operator);
    await db.query("update ops_events set detail = detail || $2::jsonb where id = $1", [audit.id, JSON.stringify({ status: response?.status ?? 404 })])
      .catch((error: unknown) => console.error(JSON.stringify({ type: "ops_api_write_audit_failed", error: clip(error) })));
    return response;
  };

  /**
   * POST /ops/ban and /ops/unban {kind: "user" | "bot", id, reason?}: ban or unban an account (its id: a Discord id
   * with no account yet is banned as it is; or its name) or a bot (its id or name). GET /ops/bans: who and what is
   * banned now, and the latest bans and unbans (`limit`, 50 by default, 500 at most). Recorded in `bans` (by
   * "operator", via "ops-api").
   */
  async function bans(command: "ban" | "unban" | "bans", request: Request, query: URLSearchParams): Promise<Response> {
    if (!config.bans) return json({ error: "bans unavailable" }, 503);
    if (command === "bans") {
      if (request.method !== "GET") return json({ error: "GET /ops/bans" }, 405);
      const limit = Number(query.get("limit") ?? 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json({ error: "limit must be an integer from 1 to 500" }, 400);
      return json(await config.bans.list(limit));
    }
    if (request.method !== "POST") return json({ error: `POST /ops/${command}` }, 405);
    const body = await request.json().catch(() => null) as { kind?: unknown; id?: unknown; reason?: unknown } | null;
    if (!body || (body.kind !== "user" && body.kind !== "bot") || typeof body.id !== "string" || !body.id.trim()
      || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000))) {
      return json({ error: "a JSON body: {\"kind\": \"user\" or \"bot\", \"id\": \"<id or name>\", \"reason\": \"<why, optional>\"}" }, 400);
    }
    try {
      const target = await Q.banTarget(db, body.kind, body.id.trim());
      if ("error" in target) return json({ error: target.error, ...(target.matches ? { matches: target.matches } : {}) }, target.status);
      const by = { by: "operator", via: "ops-api", reason: (body.reason as string | undefined) ?? "" };
      if (body.kind === "bot") return json(command === "ban" ? await config.bans.banBot(target.id, by) : await config.bans.unbanBot(target.id, by));
      return json(command === "ban" ? await config.bans.banUser(target.id, by) : await config.bans.unbanUser(target.id, by));
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message, code: error.code }, error.status);
      console.error(JSON.stringify({ type: "ops_api_failed", command, error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /**
   * POST /ops/repair/migrations {bot?, reason?, dryRun?, steps?}: put back the database steps a bot's live version dropped, which
   * its servers already ran, as a new version through the normal checks (src/app/migration-repair.ts). `bot` is its id or
   * name; dryRun true changes nothing, and with no bot lists the bots failing on their database steps in the last 24 hours.
   * `steps` ({migrations?, sharedMigrations?}, one bot only) sets those exact lists in place of the live version's, for a
   * step a version edited after it ran. A repair that isn't a dry run is recorded (ops_events `migrations_restored`,
   * whatever its status), and in bot_changes as the team's.
   */
  async function repair(rest: string[], request: Request): Promise<Response> {
    if (rest.length === 1 && rest[0] === "sources") return repairSources(request);
    if (rest.length === 1 && rest[0] === "alarms") return repairAlarms(request);
    if (rest.length !== 1 || rest[0] !== "migrations") return json({ error: "unknown repair: POST /ops/repair/migrations, /ops/repair/sources or /ops/repair/alarms" }, 404);
    if (!config.migrationRepair) return json({ error: "the migration repair is off on this node" }, 503);
    if (request.method !== "POST") return json({ error: "POST /ops/repair/migrations" }, 405);
    const body = await request.json().catch(() => null) as { bot?: unknown; reason?: unknown; dryRun?: unknown; steps?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || (body.bot !== undefined && (typeof body.bot !== "string" || !body.bot.trim()))
      || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000)) || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")) {
      return json({ error: "a JSON body: {\"bot\": \"<id or name>\", \"reason\": \"<why, optional>\", \"dryRun\": true or false, \"steps\": {\"migrations\": [...], \"sharedMigrations\": [...]} (optional)}" }, 400);
    }
    const dryRun = body.dryRun === true;
    if (body.bot === undefined && !dryRun) return json({ error: "which bot: only a dry run (dryRun: true) may leave it out, to list the bots failing on their database steps" }, 400);
    const steps = body.steps === undefined ? undefined : givenSteps(body.steps);
    if (typeof steps === "string") return json({ error: steps }, 400);
    if (steps && body.bot === undefined) return json({ error: "steps are one bot's: name it" }, 400);
    const reason = (body.reason as string | undefined)?.trim() || undefined;
    const by = { by: "operator", via: "ops-api", ...(reason ? { reason } : {}) };
    try {
      if (body.bot === undefined) return json(await config.migrationRepair.scan());
      const target = await Q.banTarget(db, "bot", (body.bot as string).trim());
      if ("error" in target) return json({ error: target.error, ...(target.matches ? { matches: target.matches } : {}) }, target.status);
      const recorded = (detail: Record<string, unknown>) => dryRun ? undefined
        : opsEvent(db, "migrations_restored", target.id, { by: by.by, via: by.via, reason: reason ? scrub(reason, 1000) : null, ...detail }, config.node ?? null);
      try {
        const view = await config.migrationRepair.repair(target.id, { dryRun, ...by, ...(steps ? { steps } : {}) });
        await recorded({ status: view.status, version: view.version ?? null, restores: view.restores ?? [], ...(view.sets ? { sets: view.sets } : {}) });
        return json(view);
      } catch (error) {
        await recorded({ status: "error", code: error instanceof ApiError ? error.code : null, error: scrub(error, 200) });
        throw error;
      }
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message, code: error.code }, error.status);
      console.error(JSON.stringify({ type: "ops_api_failed", command: "repair", error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /**
   * POST /ops/repair/alarms {dryRun, since?, bot?, reason?}: put back the alarms dropped since `since` (2026-11-24 by
   * default) whose bot is live and has not set that alarm again (src/app/alarm-repair.ts). dryRun true reads only and
   * says what it would put back: counts, per bot, a sample. A run is idempotent per (bot, name, droppedAt) and is
   * recorded (ops_events `alarms_repaired`, and `alarm_repaired` per alarm).
   */
  async function repairAlarms(request: Request): Promise<Response> {
    if (!config.alarmRepair) return json({ error: "the alarm repair is off on this node" }, 503);
    if (request.method !== "POST") return json({ error: "POST /ops/repair/alarms" }, 405);
    const body = await request.json().catch(() => null) as { dryRun?: unknown; since?: unknown; bot?: unknown; reason?: unknown; after?: unknown; limit?: unknown } | null;
    const since = body && typeof body.since === "string" ? new Date(body.since) : undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.dryRun !== "boolean"
      || (body.since !== undefined && (typeof body.since !== "string" || Number.isNaN(since!.getTime())))
      || (body.bot !== undefined && (typeof body.bot !== "string" || !body.bot.trim()))
      || (body.after !== undefined && (typeof body.after !== "string" || body.after.length > 2000))
      || (body.limit !== undefined && (!Number.isInteger(body.limit) || (body.limit as number) < 1))
      || (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000))) {
      return json({ error: "a JSON body: {\"dryRun\": true or false, \"after\": \"<the previous page's next, optional>\", \"limit\": <candidates per page, optional>, \"since\": \"<ISO time, optional: 2026-11-24>\", \"bot\": \"<id, optional>\", \"reason\": \"<why, optional>\"}" }, 400);
    }
    const dryRun = body.dryRun;
    const reason = (body.reason as string | undefined)?.trim() || undefined;
    try {
      const view = await config.alarmRepair.repair({ dryRun, ...(since ? { since } : {}), ...(body.bot ? { bot: (body.bot as string).trim() } : {}), ...(body.after ? { after: body.after as string } : {}), ...(body.limit ? { limit: body.limit as number } : {}), by: "operator", via: "ops-api", ...(reason ? { reason } : {}) });
      if (!dryRun) await opsEvent(db, "alarms_repaired", null, { by: "operator", via: "ops-api", reason: reason ? scrub(reason, 1000) : null, since: view.since, more: view.more, candidates: view.candidates, armed: view.armed, skipped: view.skipped, refused: view.refused.length }, config.node ?? null);
      return json(view);
    } catch (error) {
      console.error(JSON.stringify({ type: "ops_api_failed", command: "repair/alarms", error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /**
   * POST /ops/repair/sources {bot, expectedVersion, patch, reason, dryRun?, syncDraft?}: audited server-side partial
   * patch against a bot's full live sources in CamelFS (src/app/source-repair.ts), enforcing typecheck, bundle, and
   * strict manifest invariance. Applied repairs are recorded in `ops_events` (`sources_repaired`) and `bot_changes`.
   */
  async function repairSources(request: Request): Promise<Response> {
    if (!config.sourceRepair) return json({ error: "source repair is off on this node" }, 503);
    if (request.method !== "POST") return json({ error: "POST /ops/repair/sources" }, 405);
    const body = await request.json().catch(() => null) as {
      bot?: unknown;
      expectedVersion?: unknown;
      patch?: unknown;
      reason?: unknown;
      dryRun?: unknown;
      syncDraft?: unknown;
    } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || typeof body.bot !== "string" || !body.bot.trim()
      || typeof body.expectedVersion !== "number" || !Number.isInteger(body.expectedVersion) || body.expectedVersion < 1
      || typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000
      || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
      || (body.syncDraft !== undefined && typeof body.syncDraft !== "boolean")) {
      return json({ error: "a JSON body: {\"bot\": \"<id or name>\", \"expectedVersion\": <positive int>, \"patch\": {\"path\": \"content\" | null}, \"reason\": \"<why>\", \"dryRun\": false, \"syncDraft\": true}" }, 400);
    }
    const patch = validateSourcePatch(body.patch);
    if (typeof patch === "string") return json({ error: patch }, 400);
    const dryRun = body.dryRun === true;
    const syncDraft = body.syncDraft !== false;
    const reason = body.reason.trim();
    try {
      const target = await Q.banTarget(db, "bot", body.bot.trim());
      if ("error" in target) return json({ error: target.error, ...(target.matches ? { matches: target.matches } : {}) }, target.status);
      const result = await config.sourceRepair.repair(target.id, {
        expectedVersion: body.expectedVersion,
        patch,
        reason,
        dryRun,
        syncDraft,
        by: "operator",
        via: "ops-api",
      });
      if (!dryRun && result.body.ok && result.body.status === "repaired") {
        await opsEvent(db, "sources_repaired", target.id, {
          by: "operator",
          via: "ops-api",
          reason: scrub(reason, 1000),
          from: body.expectedVersion,
          version: result.body.version,
          files: result.body.patched,
          draftSynced: result.body.draftSynced,
        }, config.node ?? null);
      }
      return json(result.body, result.httpStatus);
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message, code: error.code }, error.status);
      console.error(JSON.stringify({ type: "ops_api_failed", command: "repair/sources", error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /**
   * POST /ops/reply {to, text, author}: a reply from the team for a report's sender (`to`: the report's id) or a user.
   * `{to, draft: true, author}` instead of `text`: the triage agent's draft for that report (triage_report_drafts), as
   * it is, once; the draft records who sent it, when, and the message.
   */
  async function reply(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { to?: unknown; text?: unknown; draft?: unknown; author?: unknown } | null;
    const fromDraft = body?.draft === true;
    if (!body || typeof body.to !== "string" || (fromDraft ? body.text !== undefined : typeof body.text !== "string") || typeof body.author !== "string") {
      return json({ error: "a JSON body: {\"to\": \"<report id, user id or name>\", \"text\": \"…\", \"author\": \"<who>\"}, or {\"to\": \"<report id>\", \"draft\": true, \"author\": \"<who>\"}" }, 400);
    }
    try {
      let text = body.text as string;
      let draft: string | null = null;
      if (fromDraft) {
        const { rows: [found] } = await db.query("select report, text, sent_at from triage_report_drafts where lower(report) = lower($1)", [body.to.trim()]);
        if (!found) return json({ error: `no draft reply for report ${body.to}: scripts/ops.ts triage lists the drafts` }, 404);
        if (found.sent_at) return json({ error: `report ${found.report}'s draft was sent already, ${(found.sent_at as Date).toISOString()}` }, 409);
        ({ text, report: draft } = found);
      }
      const sent = await sendTeamMessage(db, { to: draft ?? body.to, text, author: body.author });
      if (draft) await db.query("update triage_report_drafts set sent_message = $2, sent_at = now(), sent_by = $3 where report = $1", [draft, sent.id, sent.author]);
      // Metadata only: never the text.
      await opsEvent(db, "team_reply", sent.user.id, { message: sent.id, report: sent.report?.id ?? null, author: sent.author, chars: sent.text.length, ...(draft ? { draft: true } : {}) }, config.node ?? null);
      return json({ message: sent }, 201);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status) return json({ error: (error as Error).message }, status);
      console.error(JSON.stringify({ type: "ops_api_failed", command: "reply", error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /** GET /ops/budget/<user> reads their shared free AI allowance and what each bot spent today. */
  async function budget(user: string): Promise<Response> {
    if (!user) return json({ error: "whose budget: /ops/budget/<user id or name>" }, 400);
    const person = await onePerson(user);
    return person instanceof Response ? person : json(await budgetOf(person));
  }

  /**
   * POST /ops/budget sets free AI per month on monthly free AI and per day otherwise, from their next AI call.
   * A null amount restores the default. Each change records an ai_budget_set event.
   */
  async function setBudget(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { user?: unknown; usd?: unknown; author?: unknown } | null;
    const usd = body?.usd;
    if (!body || typeof body.user !== "string" || typeof body.author !== "string" || !(usd === null || (typeof usd === "number" && Number.isFinite(usd)))) {
      return json({ error: "a JSON body: {\"user\": \"<user id or name>\", \"usd\": <free AI dollars per month on monthly free AI, per day otherwise, or null for everyone's>, \"author\": \"<who>\"}" }, 400);
    }
    if (usd !== null && (usd <= 0 || usd > OWN_BUDGET_MAX_USD)) return json({ error: `usd: more than 0 and at most ${OWN_BUDGET_MAX_USD} dollars per month on monthly free AI, per day otherwise` }, 400);
    try {
      const person = await onePerson(body.user);
      if (person instanceof Response) return person;
      let before: number | string | null = null;
      try {
        const change = async (sql: Sql | Db) => {
          const { rows: [old] } = await sql.query("update users u set ai_daily_usd = $2 from users old where u.id = $1 and old.id = u.id returning old.ai_daily_usd", [person.id, usd]);
          before = old.ai_daily_usd;
        };
        if (config.credits) await config.credits.applyAllowances(person.id, new Date(), change);
        else await change(db);
      } catch (error) { return json({ error: `camelRun refused the allowance, the saved budget was not changed: ${clip(error)}` }, 502); }
      await opsEvent(db, "ai_budget_set", person.id, { usd, before: before === null ? null : Number(before), author: body.author.slice(0, 100) }, config.node ?? null);
      return json(await budgetOf(person));
    } catch (error) {
      console.error(JSON.stringify({ type: "ops_api_failed", command: "budget", error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  async function budgetOf(person: { id: string; name: string }) {
    const monthly = config.credits?.isMonthlyCovered(person.id) ?? false;
    const purchases = monthly && await hasPurchasesSchema(db);
    const { rows: [own] } = monthly
      ? await db.query(`select ai_daily_usd, ${monthlyAllowanceSql("u", "now()", purchases)} as effective,
          ${activePaidTierSql("u.id", "now()", purchases)} as plan from users u where id = $1`, [person.id])
      : await db.query(`select ai_daily_usd, ${dailyAllowanceSql("users", "$2")} as effective from users where id = $1`, [person.id, config.aiDailyUsd ?? FREE_TIER.botDailyUsd]);
    const { rows: bots } = await db.query(`
      select b.bot, d.name, coalesce(s.usd - s.decide_usd, 0) as spent from app_bots b
      left join discord_bots d on d.bot = b.bot
      left join bot_ai_spend s on s.bot = b.bot and s.day = (now() at time zone 'utc')::date
      where b.owner = $1 order by b.created_at`, [person.id]);
    const ownUsd = own.ai_daily_usd === null ? null : Number(own.ai_daily_usd);
    const allowanceUsd = Number(own.effective);
    const base = {
      user: person, ownUsd, period: monthly ? "month" : "day", defaultUsd: monthly ? FREE_TIER.monthlyUsd : config.aiDailyUsd ?? null,
      // Older readers use dailyUsd for the effective allowance, including on monthly accounts.
      allowanceUsd, dailyUsd: allowanceUsd, ...(monthly ? { plan: own.plan } : {}),
      bots: bots.map(row => ({ id: row.bot as string, name: row.name as string | null, spentTodayUsd: Math.round(Number(row.spent) * 1e4) / 1e4 })),
    };
    return config.credits ? { ...base, ...await creditsOf(config.credits, person.id, base.bots, monthly ? MONTHLY_POOL_KEY : "bot:*") } : base;
  }

  /**
   * What camelRun counts: each bot's day (its bucket's spend, allowance and balance alike), the
   * person's own allowance there, their balance, and their latest ledger entries. A read that fails says so, and the
   * day's records here stand.
   */
  async function creditsOf(credits: EndUserCredits, owner: string, bots: Array<{ id: string; name: string | null; spentTodayUsd: number }>, poolKey: string) {
    const usd = (micro: number) => Math.round(micro / 100) / 1e4;
    try {
      const now = Date.now();
      // The monthly pool spans days. The per-bot figures here are for this UTC day alone.
      const [user, ledger, spend] = await Promise.all([
        credits.get(owner, [], now), credits.ledger(owner, { limit: 10 }),
        credits.days(owner, { from: utcDay(now), to: utcDay(now + 86_400_000) }),
      ]);
      const byBucket = new Map(spend.days[0]?.buckets.map(b => [b.bucket, spentUsdOf(b.freeRaw, b.paidCharged)]));
      const own = (user.overrides as typeof user.overrides & { sharedAllowances?: Record<string, number> }).sharedAllowances?.[poolKey];
      return {
        source: "camelRun",
        bots: bots.map(bot => ({ ...bot, spentTodayUsd: Math.round((byBucket.get(botBucket(bot.id)) ?? 0) * 1e4) / 1e4 })),
        credit: { ownUsd: own === undefined ? null : usd(own), balanceUsd: usd(user.balance), day: user.today.day },
        ledger: ledger.entries.map(entry => ({
          at: new Date(entry.createdAt).toISOString(), kind: entry.kind, bucket: entry.bucket, amountUsd: usd(entry.amount), rawUsd: usd(entry.raw),
          allowanceUsd: usd(entry.allowance), call: typeof entry.metadata?.call === "string" ? entry.metadata.call : typeof entry.metadata?.kind === "string" ? entry.metadata.kind : null,
        })),
      };
    } catch (error) {
      return { source: "camel-bots", creditError: clip(error) };
    }
  }

  async function oneBot(target: string): Promise<string | Response> {
    const ids = await Q.findBots(db, target);
    if (!ids.length) return json({ error: `no bot ${target}` }, 404);
    if (ids.length > 1) return json({ error: `${ids.length} bots are named ${target}: ask by id`, matches: ids }, 409);
    return ids[0]!;
  }

  /** The one user `user` (an id or a name) is, or the answer that says there is none, or more than one. */
  async function onePerson(user: string): Promise<{ id: string; name: string } | Response> {
    const found = await Q.findUsers(db, user);
    if (!found.length) return json({ error: `no user ${user}` }, 404);
    if (found.length > 1) return json({ error: `${found.length} users are named ${user}: ask by id`, matches: found }, 409);
    return found[0];
  }

  /**
   * GET /ops/code/<bot id or name>: its live version's files, as paths and sizes; `version=N` a released one's, `saved=1`
   * the saved code's; `path=` one file's content. `by=` is who's reading, on a token the team shares. Recorded.
   */
  async function code(bot: string, query: URLSearchParams): Promise<Response> {
    if (!bot) return json({ error: "which bot: /ops/code/<id or name>" }, 400);
    if (!config.code) return json({ error: "the web API is off on this node" }, 404);
    const version = query.get("version");
    if (version !== null && !/^[1-9]\d{0,8}$/.test(version)) return json({ error: "version must be a version's number" }, 400);
    try {
      return json(await readBotCode(db, config.code, {
        bot, saved: query.get("saved") === "1", ...(version !== null ? { version: Number(version) } : {}), ...(query.has("path") ? { path: query.get("path")! } : {}),
        by: (query.get("by") ?? "").slice(0, 100) || "operator", via: "operator", node: config.node ?? null,
      }));
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message, code: error.code }, error.status);
      throw error;
    }
  }

  async function builder(user: string, query: URLSearchParams): Promise<Response> {
    if (!user) return json({ error: "whose builder: /ops/builder/<user id or name>" }, 400);
    const found = await Q.findUsers(db, user);
    if (!found.length) return json({ error: `no user ${user}` }, 404);
    if (found.length > 1) return json({ error: `${found.length} users are named ${user}: ask by id`, matches: found }, 409);
    const [person] = found;
    const content = query.get("content") === "1";
    const { rows: [agent] } = await db.query("select agent, open_bot, spend_day from builder_agents where owner = $1", [person.id]);
    // The last 24 hours and the last one's time from ops_events (kept 14 days); in all and the last day from builder_daily (for good).
    const { rows: [sends] } = await db.query(`
      select count(*) filter (where at > now() - interval '24 hours')::int as day, max(at) as last_at,
        (select coalesce(sum(messages), 0)::int from builder_daily where owner = $1) as total,
        (select to_char(max(day), 'YYYY-MM-DD') from builder_daily where owner = $1) as last_day
      from ops_events where kind = 'builder_send' and subject = $1`, [person.id]);
    const { rows: budget } = await db.query(
      "select at from ops_events where kind = 'builder_budget' and subject = $1 and at > now() - interval '7 days' order by id desc limit 5", [person.id]);
    const base = {
      user: person, agent: agent?.agent ?? null, openBot: agent?.open_bot ?? null,
      sends: {
        last24h: sends.day as number, total: sends.total as number, lastAt: sends.last_at ? (sends.last_at as Date).toISOString() : null,
        lastDay: sends.last_day as string | null,
      },
      budgetHits: budget.map(row => (row.at as Date).toISOString()),
    };
    if (!agent) return json({ ...base, turns: [] });
    if (!config.camelRun) return json({ ...base, turns: null, turnsError: "camelRun is not configured on this node" });
    if (content) await opsEvent(db, "ops_content_read", person.id, { reason: (query.get("reason") ?? "").slice(0, 200) || null }, config.node ?? null);
    const limit = Math.min(Math.max(Number(query.get("messages")) || 60, 10), 300);
    try {
      const page = await config.camelRun.history(agent.agent, limit, AbortSignal.timeout(20_000));
      const turns = Q.builderTurns((page?.entries ?? []).map(entry => entry.message), content);
      return json({ ...base, content, turns: turns.reverse().slice(0, Number(query.get("turns")) || 15) });
    } catch (error) {
      return json({ ...base, turns: null, turnsError: clip(error) });
    }
  }
}
