/** Call bot features as the persistent owner or its real coordinated code child, as the personal builder does. */
import assert from "node:assert/strict";
import type { Db } from "../src/db.ts";
import { OWNER_TOOLS, WORKER_TOOLS } from "../src/api/bot-workers.ts";
import type { FakeCamelRun } from "./camelrun.ts";

export type ToolIdentity = { subject: string; context: Record<string, unknown>; agent: string; actor?: string; parentAgentId?: string; rootAgentId?: string };
export function ownerToolRouter(db: Db, camelRun: FakeCamelRun, base: string, tools: string) {
  const endpoint = (request: Request) => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  camelRun.serveTools(endpoint);
  const children = new Map<string, ToolIdentity>();
  return async (name: string, args: Record<string, unknown>, front: ToolIdentity): Promise<ToolIdentity> => {
    if (front.context.builder !== "user" || ![...OWNER_TOOLS, "request_bot_token", "remove_app"].includes(name as never)) return front;
    if (name === "request_bot_token" && !args.bot && !args.app) return front;
    const ref = typeof args.bot === "string" ? args.bot.replace(/^@/, "") : "";
    const { rows: [bot] } = await db.query(`select b.bot,b.owner as personal_owner,w.agent,w.owner from app_bots b join discord_bots d using(bot) join bot_workers w using(bot)
      where b.bot=$1 or d.name=lower($1) or ($1='' and $3::text is not null and d.app=$3)
      or ($1='' and $3::text is null and b.bot=(select open_bot from builder_agents where owner=$2))
      order by (b.bot=$1) desc limit 1`, [ref, front.subject, args.app ?? null]);
    if (!bot) return front;
    const owner: ToolIdentity = { subject: bot.owner, agent: bot.agent, context: { builder: "worker", bot: bot.bot }, actor: front.subject, rootAgentId: front.agent, parentAgentId: front.agent };
    if (!WORKER_TOOLS.includes(name as never) || (bot.personal_owner && bot.personal_owner !== front.subject)) return owner;
    const key = `${bot.bot}:${front.agent}`;
    const prior = children.get(key);
    if (prior && camelRun.agent(prior.agent)) return prior;
    const work = await camelRun.runtime.callTool(endpoint, tools, "implement_bot", { task: "Exercise the requested bot feature" }, owner);
    assert.ok(work && !work.isError, JSON.stringify(work));
    const agent = (work as unknown as { _meta: Record<string, { agent: string }> })._meta["camelrun/spawn"].agent;
    const child = { ...owner, agent, parentAgentId: owner.agent, context: { builder: "worker", bot: bot.bot, implementation: true } };
    children.set(key, child);
    return child;
  };
}
