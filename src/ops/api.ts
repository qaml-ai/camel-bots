import { createHash, timingSafeEqual } from "node:crypto";
import type { Db } from "../db.ts";
import type { CamelRun } from "../app/camelrun.ts";
import { clip, opsEvent } from "./events.ts";
import type { UserEmail } from "../api/user-email.ts";
import type { OwnerNotices } from "./owner-notices.ts";
import * as Q from "./queries.ts";
import { recentReports, sendTeamMessage } from "../api/team-messages.ts";

/**
 * The operator API (docs/operations/observability.md): JSON under /ops/, for scripts/ops.ts. Every request carries
 * `Authorization: Bearer <OPS_TOKEN>`; without OPS_TOKEN configured, /ops/ is not served at all (404). What it
 * answers is metadata: never tokens, client secrets, sessions or people's messages, except the builder's messages with
 * `content=1`, and every such read is recorded (ops_events `ops_content_read`). It reads only, except `POST
 * /ops/reply`, which stores a reply from the team for a user (src/api/team-messages.ts): no turn, no AI, nothing sent.
 */
export interface OpsApiConfig {
  db: Db;
  token?: string;
  /** For `builder`: camel-builder's history in camelRun. */
  camelRun?: CamelRun;
  node?: string;
  /** For `notices`: who would be told their app's bot is offline (a dry run: nothing is sent). */
  ownerNotices?: OwnerNotices;
  /** For `reply` with `email`: emailing the reply too (src/api/user-email.ts). */
  userEmail?: UserEmail;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const digest = (value: string) => createHash("sha256").update(value).digest();

/** Whether `header` is `Bearer <token>`: compared as hashes, in constant time whatever either's length. */
export function opsAuthorized(header: string | null, token: string): boolean {
  const given = /^Bearer (.+)$/.exec(header ?? "")?.[1] ?? "";
  return timingSafeEqual(digest(given), digest(token)) && given.length > 0;
}

export function opsHandler(config: OpsApiConfig): (request: Request) => Promise<Response | null> {
  const { db } = config;
  return async request => {
    const url = new URL(request.url);
    if (url.pathname !== "/ops" && !url.pathname.startsWith("/ops/")) return null;
    if (!config.token) return null;
    if (!opsAuthorized(request.headers.get("authorization"), config.token)) return json({ error: "unauthorized" }, 401);
    const [, , command, ...rest] = url.pathname.split("/");
    if (command === "reply") return request.method === "POST" ? await reply(request) : json({ error: "POST /ops/reply" }, 405);
    if (request.method !== "GET") return json({ error: "read-only: GET only, but for POST /ops/reply" }, 405);
    const arg = rest.length ? decodeURIComponent(rest.join("/")) : "";
    const query = url.searchParams;
    try {
      switch (command) {
        case "users": return json({ users: await Q.users(db, Math.min(Number(query.get("limit")) || 100, 500)) });
        case "bots": {
          if (!arg) return json({ error: "which bot: /ops/bots/<id or name>" }, 400);
          const ids = await Q.findBots(db, arg);
          if (!ids.length) return json({ error: `no bot ${arg}` }, 404);
          if (ids.length > 1) return json({ error: `${ids.length} bots are named ${arg}: ask by id`, matches: ids }, 409);
          return json({ bot: await Q.bot(db, ids[0]) });
        }
        case "errors": return json(await Q.errors(db, Q.sinceSeconds(query.get("since"), "1h")));
        case "apps": return json({ apps: await Q.apps(db) });
        case "signups": return json(await Q.signups(db, Q.sinceSeconds(query.get("since"), "24h")));
        case "inbox": return json(await Q.inbox(db));
        case "health": return json(await Q.health(db));
        case "findings": return json({ findings: await Q.findings(db, Math.min(Number(query.get("days")) || 7, 30)) });
        case "builder": return await builder(arg, query);
        case "reports": return json({ reports: await recentReports(db, Q.sinceSeconds(query.get("since"), "7d")) });
        case "notices": return config.ownerNotices ? json(await config.ownerNotices.plan()) : json({ error: "own apps are off on this node" }, 404);
        default: return json({ error: "unknown command", commands: ["users", "bots/<bot>", "errors", "apps", "signups", "builder/<user>", "inbox", "health", "findings", "notices", "reports", "POST reply"] }, 404);
      }
    } catch (error) {
      if ((error as Error).message.startsWith("since ")) return json({ error: (error as Error).message }, 400);
      console.error(JSON.stringify({ type: "ops_api_failed", command, error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  };

  /**
   * POST /ops/reply {to, text, author, email?}: a reply from the team for a report's sender (`to`: the report's id) or a
   * user. With `email: true`, it's emailed too when we have their address and they haven't unsubscribed; the answer
   * says how that went, with the address masked.
   */
  async function reply(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { to?: unknown; text?: unknown; author?: unknown; email?: unknown } | null;
    if (!body || typeof body.to !== "string" || typeof body.text !== "string" || typeof body.author !== "string" || (body.email !== undefined && typeof body.email !== "boolean")) {
      return json({ error: "a JSON body: {\"to\": \"<report id, user id or name>\", \"text\": \"…\", \"author\": \"<who>\", \"email\": false}" }, 400);
    }
    if (body.email && !config.userEmail) return json({ error: "email isn't set up on this node" }, 503);
    try {
      const sent = await sendTeamMessage(db, { to: body.to, text: body.text, author: body.author });
      const emailed = body.email ? await emailReply(sent) : null;
      // Metadata only: never the text, nor the address.
      await opsEvent(db, "team_reply", sent.user.id, { message: sent.id, report: sent.report?.id ?? null, author: sent.author, chars: sent.text.length, email: emailed?.result ?? null }, config.node ?? null);
      return json({ message: { ...sent, ...(emailed ? { email: emailed } : {}) } }, 201);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status) return json({ error: (error as Error).message }, status);
      console.error(JSON.stringify({ type: "ops_api_failed", command: "reply", error: (error as Error).message }));
      return json({ error: clip(error) }, 500);
    }
  }

  /** Email a team reply (and mark it emailed): what they read, and where to answer. */
  async function emailReply(sent: Awaited<ReturnType<typeof sendTeamMessage>>) {
    const userEmail = config.userEmail!;
    const about = sent.report ? ` about your report "${sent.report.summary.replace(/[\r\n]+/g, " ").slice(0, 120)}"` : "";
    const emailed = await userEmail.send(sent.user.id, {
      subject: "A message from the camel team",
      text: [`The camel team wrote to you${about}:`, "", sent.text, "", `To answer, message camel-builder: ${new URL("/", userEmail.publicUrl)}`].join("\n"),
    }, "team_reply");
    if (emailed.result === "sent") await db.query("update team_messages set emailed_at = now() where id = $1", [sent.id]);
    return emailed;
  }

  async function builder(user: string, query: URLSearchParams): Promise<Response> {
    if (!user) return json({ error: "whose builder: /ops/builder/<user id or name>" }, 400);
    const found = await Q.findUsers(db, user);
    if (!found.length) return json({ error: `no user ${user}` }, 404);
    if (found.length > 1) return json({ error: `${found.length} users are named ${user}: ask by id`, matches: found }, 409);
    const [person] = found;
    const content = query.get("content") === "1";
    const { rows: [agent] } = await db.query("select agent, open_bot, spend_day from builder_agents where owner = $1", [person.id]);
    const { rows: [sends] } = await db.query(`
      select count(*) filter (where at > now() - interval '24 hours')::int as day, count(*)::int as total, max(at) as last_at
      from ops_events where kind = 'builder_send' and subject = $1`, [person.id]);
    const { rows: budget } = await db.query(
      "select at from ops_events where kind = 'builder_budget' and subject = $1 and at > now() - interval '7 days' order by id desc limit 5", [person.id]);
    const base = {
      user: person, agent: agent?.agent ?? null, openBot: agent?.open_bot ?? null,
      sends: { last24h: sends.day as number, total: sends.total as number, lastAt: sends.last_at ? (sends.last_at as Date).toISOString() : null },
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
