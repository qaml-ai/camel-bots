import type { Db } from "../src/db.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, BUILDER_V2_TOOLS_PATH } from "../src/app/builder-v2.ts";
import type { fakeCamelRun } from "./camelrun.ts";

/** An active manager brief for tests of draft tools. Dispatch and admission are tested in shared-bots.test.ts. */
export async function managerFixture(db: Db, run: Awaited<ReturnType<typeof fakeCamelRun>>, builder: { subject: string; agent: string }, bot: string) {
  const { rows: [row] } = await db.query("select repo_id from app_bots where bot = $1", [bot]);
  const context = { builder: "manager", bot };
  const res = await run.fetch(`${run.url}/v2/agents/${encodeURIComponent(`test-manager-${bot}`)}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${run.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "test-manager",
      ...(row?.repo_id ? { repoId: row.repo_id } : {}),
      toolIdentity: { subject: builder.subject, context },
    }),
  });
  const created = await res.json() as { id: string };
  await db.query(
    "insert into bot_managers (bot, agent, v2_agent) values ($1, $2, $2) on conflict (bot) do update set agent = excluded.agent, v2_agent = excluded.v2_agent",
    [bot, created.id],
  );
  // Each helper call represents tools in a fresh active run, even when the preceding helper settled its fixture.
  const request = `test-brief-${bot}`;
  await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state)
    values ($1,$2,$3,$4,$5,$1,$1 || '-answer','Test draft tools','Test draft tools','sent') on conflict (id) do update set state = 'sent', status = 'running'`,
    [request, bot, created.id, builder.subject, builder.agent]);
  return { identity: { subject: builder.subject, agent: created.id, context, tenant: run.v2Tenant.tenantId }, request };
}

/** Call a draft tool as the manager, then mark this fixture brief settled so later owner-side checks can run. */
export async function managerTool(db: Db, run: Awaited<ReturnType<typeof fakeCamelRun>>, mcp: (request: Request) => Promise<Response>, tools: string, builder: { subject: string; agent: string }, bot: string, name: string, args: Record<string, unknown>) {
  const fixture = await managerFixture(db, run, builder, bot);
  const managerTools = tools.endsWith(BUILDER_V2_TOOLS_PATH) ? tools.slice(0, -BUILDER_V2_TOOLS_PATH.length) + BUILDER_V2_MANAGER_TOOLS_PATH : tools;
  try {
    const request = new Request(managerTools, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await run.runtime.token(fixture.identity, managerTools, { claims: { req: fixture.request } })}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await (await mcp(request)).json()).result;
  } finally {
    await db.query("update manager_briefs set state = 'delivered' where id = $1", [fixture.request]);
  }
}
