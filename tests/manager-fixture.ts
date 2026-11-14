import { Agents } from "@camelai/run";
import type { Db } from "../src/db.ts";
import type { fakeCamelRun } from "./camelrun.ts";

/** An active manager brief for tests of draft tools. Dispatch and admission are tested in shared-bots.test.ts. */
export async function managerFixture(db: Db, run: Awaited<ReturnType<typeof fakeCamelRun>>, builder: { subject: string; agent: string }, bot: string) {
  const runtime = new Agents({ apiKey: run.apiKey, url: run.url, fetch: run.fetch }).runtime;
  const { rows: [row] } = await db.query("select draft_volume from app_bots where bot = $1", [bot]);
  const context = { builder: "manager", bot };
  const { session } = await runtime.upsertAgent(`test-manager-${bot}`, { subject: builder.subject, context, name: "test-manager" });
  await runtime.setMounts(session.id, [{ path: "/bot", volumeId: row.draft_volume, mode: "rw" }]);
  await db.query("insert into bot_managers (bot, agent) values ($1, $2) on conflict (bot) do update set agent = excluded.agent", [bot, session.id]);
  // Each helper call represents tools in a fresh active run, even when the preceding helper settled its fixture.
  const request = `test-brief-${bot}`;
  await db.query(`insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state)
    values ($1,$2,$3,$4,$5,$1,$1 || '-answer','Test draft tools','Test draft tools','sent') on conflict (id) do update set state = 'sent', status = 'running'`,
    [request, bot, session.id, builder.subject, builder.agent]);
  return { identity: { subject: builder.subject, agent: session.id, context }, request };
}

/** Call a draft tool as the manager, then mark this fixture brief settled so later owner-side checks can run. */
export async function managerTool(db: Db, run: Awaited<ReturnType<typeof fakeCamelRun>>, mcp: (request: Request) => Promise<Response>, tools: string, builder: { subject: string; agent: string }, bot: string, name: string, args: Record<string, unknown>) {
  const fixture = await managerFixture(db, run, builder, bot);
  try {
    const request = new Request(tools, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await run.runtime.token(fixture.identity, tools, { claims: { req: fixture.request } })}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await (await mcp(request)).json()).result;
  } finally {
    await db.query("update manager_briefs set state = 'delivered' where id = $1", [fixture.request]);
  }
}
