/** Call bot features as the persistent owner or its real coordinated code child, as the personal builder does. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
    if (["draw_picture", "save_file"].includes(name) && !args.bot) return front;
    if (name === "request_bot_token" && !args.bot && !args.app) return front;
    const ref = typeof args.bot === "string" ? args.bot.replace(/^@/, "") : "";
    const { rows: [bot] } = await db.query(`select b.bot,b.owner as personal_owner,w.agent,w.owner from app_bots b join discord_bots d using(bot) join bot_workers w using(bot)
      where b.bot=$1 or d.name=lower($1) or ($1='' and $3::text is not null and d.app=$3)
      or ($1='' and $3::text is null and (b.bot=(select open_bot from builder_agents where owner=$2) or ($4 and b.owner=$2)))
      order by (b.bot=$1) desc limit 1`, [ref, front.subject, args.app ?? null, name === "list_installs"]);
    if (!bot) return front;
    const owner: ToolIdentity = { subject: bot.owner, agent: bot.agent, context: { builder: "worker", bot: bot.bot }, actor: front.subject, rootAgentId: front.agent, parentAgentId: front.agent };
    if (!WORKER_TOOLS.includes(name as never) || (bot.personal_owner && bot.personal_owner !== front.subject)) return owner;
    const key = `${bot.bot}:${front.agent}`;
    const prior = children.get(key);
    if (prior && camelRun.agent(prior.agent)) return prior;
    const work = await camelRun.runtime.callTool(endpoint, tools, "implement_bot", { task: "Exercise the requested bot feature" }, owner, { idempotencyKey: randomUUID() });
    assert.ok(work && !work.isError, JSON.stringify(work));
    const agent = (work as unknown as { _meta: Record<string, { agent: string }> })._meta["camelrun/spawn"].agent;
    const child = { ...owner, agent, parentAgentId: owner.agent, context: { builder: "worker", bot: bot.bot, implementation: true } };
    children.set(key, child);
    return child;
  };
}

/** Share only the picture arguments, through the real personal-to-owner handoff, then use its returned paths. */
export async function shareToolPictures(db: Db, camelRun: FakeCamelRun, base: string, tools: string, front: ToolIdentity, args: Record<string, unknown>) {
  const fields = ["avatar", "banner"].filter(field => typeof args[field] === "string" && String(args[field]).startsWith("/workspace/"));
  if (!fields.length) return args;
  const ref = String(args.bot ?? "").replace(/^@/, "");
  const { rows: [bot] } = await db.query(`select b.bot from app_bots b join discord_bots d using(bot)
    where b.owner=$2 and (b.bot=$1 or d.name=lower($1) or ($1='' and d.app=$3)) order by (b.bot=$1) desc limit 1`, [ref, front.subject, args.app ?? null]);
  if (!bot) return args;
  const result = await camelRun.runtime.callTool(request => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit), tools,
    "work_on_bot", { bot: bot.bot, task: "Apply the person's selected picture files to this bot", files: fields.map(field => args[field]) }, front, { idempotencyKey: randomUUID() });
  assert.ok(result && !result.isError, JSON.stringify(result));
  const task = (result as unknown as { _meta: { "camelrun/spawn": { task: string } } })._meta["camelrun/spawn"].task;
  const marker = "Selected files in your implementation agent's workspace: ";
  const paths = JSON.parse(task.slice(task.indexOf(marker) + marker.length)) as string[];
  assert.equal(paths.length, fields.length);
  return { ...args, ...Object.fromEntries(fields.map((field, index) => [field, paths[index]])) };
}
